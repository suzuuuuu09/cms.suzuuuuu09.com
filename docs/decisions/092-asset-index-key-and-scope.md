# ADR-092: asset_index の行を (key, scope) で識別する

## Status

Accepted

## Date

2026-12-11

## Context

[ADR-072](072-r2-asset-index-and-orphan-cleanup.md)は索引の行を `key` の単一主キーで定義し、`scope` は予約として `"draft"` だけを書き込む前提だった。その後[ADR-083](083-publication-assets-and-deploy-status.md)の公開時コピーが、同じキーを `scope: "public"` として書き込むようになった。公開後も下書き側のオブジェクトは `DRAFT_ASSETS` に残るため、同じキーの行が両スコープに正当に共存する。

ところが主キーは `key` のままで、upsert の `ON CONFLICT(key)` は `scope` も上書きし、削除も `WHERE key = ?` で行っていた。そのため次の不整合が生じた（GitHub issue #104）。

1. 公開時に `public` 行で `draft` 行が上書きされると、参照がなくなった下書き画像が孤立判定（`scope: "draft"` のみ参照）に現れない。
2. 索引再構築で `replaceScope("draft", ...)` を実行すると、公開済みキーが `draft` に上書きされ、公開側の一覧から消える。
3. 下書き画像の削除は下書きオブジェクトしか消さないのに、公開側のインデックス行まで消える（公開 R2 オブジェクト自体はこの処理では削除されない）。

## Decision

- 索引の行は `(key, scope)` で識別する。SQLite の定義は `PRIMARY KEY (key, scope)`、upsert は `ON CONFLICT(key, scope) DO UPDATE`（`scope` は更新しない）、削除は `remove(key, scope)` の `DELETE ... WHERE key = ? AND scope = ?` とする。インメモリ索引も `${scope}:${key}` をキーにする。
- `replaceScope` は従来どおり対象スコープの行だけを消して入れ替える。複合キーにより、同じキーの他スコープの行は上書きされずに残る。
- ストア境界の削除はスコープ必須にする。下書きの確認付き削除（`deleteAsset`）は `remove(key, "draft")` だけを呼び、公開側のコピーとその行には触れない。書き込み調整役の `deleteIndexedAsset(key, scope)` も両層でスコープを受け取る。
- 既存の Durable Object SQLite への移行は `createAssetIndex` の起動時に行う。`PRAGMA table_info` で主キーの列順（`key` が1、`scope` が2）を確認し複合主キーでなければ、旧テーブルを `asset_index_new`（複合主キー付き）へ全行コピーしてから旧テーブルを置き換える。SQLite は主キーを後から広げられないため、残っていた `asset_index_new` の削除・作成・コピー・削除・リネームは1つのトランザクションで原子的に行う。トランザクションの実行関数は必須の引数とし、書き込み調整役は `transactionSync` を渡す。既定値を置くと、渡し忘れた呼び出し側が非原子的移行を静かに実行してしまうためである。新規 DB は新しい定義で直接作り、移行済みのテーブルには何もしない。
- 公開時の記録（[ADR-083](083-publication-assets-and-deploy-status.md)の `copyPublicationAssets` がコピー完了後に `public` 行を記録する処理）は変更しない。複合キーにより、この記録が下書き行を上書きしなくなる。

## Alternatives Considered

- **主キーを `key` のままにし、他スコープの行を推定する**：両バケットのオブジェクトは独立に存在する（下書きだけ、公開だけ、両方）。一方の行から他方を推定すると、削除したはずの下書き行が復活したり、孤立の下書きが隠れたりする。採用しない。
- **スコープごとに別テーブルにする**：一覧や検索で両スコープを横断する処理が増えるだけで、1テーブルに複合主キーを付けるだけで足りる。採用しない。
- **移行せず旧テーブルを捨てる**：残っている行まで失われる。再構築が直せるのは `draft` スコープだけであり（後述）、公開側の行は復元できない。既存行はコピーして保持する。

## Consequences

- 同じキーを `draft` と `public` の両スコープに保持でき、公開・再構築・下書き削除・孤立判定が互いの行を壊さなくなった。回帰テストは `apps/cms/tests/asset-index.test.ts`、`apps/cms/tests/asset-manager.test.ts`、`apps/cms/tests/publication-assets.test.ts` に追加した。
- 移行は旧テーブルを検出した起動時に一度だけ走り、トランザクションで原子的に行う。本番 Durable Object での移行そのものはデプロイ時に確認する事項であり、この変更のテストでは Node の SQLite で同じ SQL を実行して確認した。
- 修正前にすでに上書きされた行は、旧テーブルだけからは復元できない。索引再構築（`POST /api/assets/index/rebuild`）が作り直すのは `draft` スコープだけであり、`DRAFT_ASSETS` の実物から下書き行は復旧できる。一方、`public` スコープの再構築は存在しないため、修正前に失われた公開行は再構築では戻らない。すでに公開バケットにあるキーの再公開でも、コピーが走らないため記録は行われない。したがって `PUBLIC_ASSETS` には実物があるのに公開側の一覧にない行が残ることがあり、これを直すには公開スコープの再構築か再記録の経路が別途必要である。
- [ADR-072](072-r2-asset-index-and-orphan-cleanup.md)の「`key`（主キー）」という定義と、`scope` は `"draft"` だけを書き込むという前提は、この ADR に置き換える。ADR-072 のその他の決定（索引の置き場所、一覧は索引から返すこと、再構築は全ページ成功後に置き換えることなど）は現行のままである。
