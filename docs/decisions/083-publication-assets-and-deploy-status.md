# ADR-083: 公開時のアセットのコピーとデプロイ状態の表示

## Status

Accepted（デプロイ状態の表示範囲は [ADR-086](086-ux-hardening-after-production.md) で、同じタブの記事一覧まで広げた。公開に失敗したときのコピーの扱いは [ADR-108](108-sweep-unused-public-copies.md) で置き換えた）

## Date

2026-12-10

## Context

[ADR-040](040-publication-and-references.md) の公開手順は、参照する新規アセットを公開用の R2 へコピーし、確認してから main を更新するとしている（手順 2）。また、main への反映とデプロイの成功を区別し、失敗したら再試行できるようにするとしている（手順 4）。[ADR-082](082-publication-on-github-store.md) では、この 2 つを後続に回していた。

利用者は 2026-12-10 に次のことを決めた。

- アセットのコピーは、Phase 5 では偽の R2 でのテストまでとする。実際の公開バケットへの接続は Phase 6 で行う。
- デプロイ状態の表示のために、GitHub App に「Actions: Read」の権限だけを足す。再試行は GitHub の画面で行い、「Actions: Write」は足さない。

新規アセットのキーは `assets/<slug>-<Unixミリ秒>.<拡張子>` で、非公開バケット（`DRAFT_ASSETS`）に保存されている（[ADR-068](068-r2-image-upload.md)）。R2 への書き込みは、すべて書き込み調整役の予約を通す（[ADR-056](056-zero-cost-configuration.md)、[ADR-067](067-r2-write-reservations.md)）。

## Decision

### 公開時のアセットのコピー

- 公開する内容（遷移後の本文と Frontmatter）から、[ADR-072](072-r2-asset-index-and-orphan-cleanup.md) の `extractReferencedAssetKeys` と同じ規則で、参照するアセットのキーを集める。
- 公開用の R2 はバインディング `PUBLIC_ASSETS` で受け取る。Phase 5 では `void.config.ts` に宣言しない。
- キーごとに、次のように扱う。
  1. 公開用の R2 にあれば、何もしない。
  2. なく、非公開バケットにあれば、コピーする。手順は次のとおり。
     - 予約を取る（`bytes` は本体のサイズ、`classAOperations` は 1）。
     - 非公開バケットからストリームで読み、公開用の R2 に「存在しない場合だけ書く」条件付きで書く。`customMetadata` の `sha256` は引き継ぎ、`put` の `sha256` オプションにも渡して、本文の照合は R2 自身に行わせる（[ADR-080](080-browser-video-upload.md) と同じ方法）。
     - 非公開バケットの本体に `sha256` のメタデータがない場合は照合できないため、コピーせずに 503 で止める。
     - アセット索引に `scope: "public"` で記録する。
  3. どちらにもなければ、公開を新しいエラー `422 MISSING_ASSETS` で拒否する。`details.keys` に見つからなかったキーを入れる。
- `PUBLIC_ASSETS` がない場合の扱いは次のとおり。
  - 非公開バケットにだけあるキーを参照する記事の公開は、`503 UPSTREAM_MISCONFIGURED` で拒否する（fail closed）。
  - 非公開バケットにないキーは、既存の公開アセットとみなして検査しない。既存の記事は、CMS が接続していない公開バケットの画像を参照しているためである。
- コピーは main の更新の前に行う。コピーの後で公開が失敗しても、コピーしたアセットは削除しない。次の公開では、手順 1 で何もしない。（使われないまま残ったコピーは、[ADR-108](108-sweep-unused-public-copies.md) の掃除で消す）
- 予約が取れない場合や、予約の台帳を読めない場合は、書き込まずに `503` を返す（ADR-067 と同じ）。
- 公開前の確認（`GET /api/articles/publication-check`）は、コピーが必要なキーと、見つからないキーも返す。書き込みはしない。

### デプロイ状態の表示

- `GET /api/articles/deploy-status?commitSha=<sha>`（Web 限定）を追加する。GitHub REST の `GET /repos/{owner}/{repo}/actions/runs?head_sha=<sha>&event=push` を読み、状態を次の 4 つにまとめて返す。
  - `pending`：実行がまだない、または実行中のものがある
  - `success`：すべて成功した
  - `failure`：失敗した実行がある。最初に失敗した実行の URL も返す
  - `unknown`：App に Actions の権限がなく、読めない（`403`・`404`）
- 画面は、公開の後に 10 秒ごとに状態を取得する。`success`・`failure`・`unknown` になったら止める。`pending` が 10 分続いた場合も止める。`failure` では GitHub の実行へのリンクを出し、再試行は GitHub の画面で行う。
- 状態は保存しない。公開直後の画面でだけ表示する。

## Alternatives Considered

- **アセットのコピーを main の更新の後に行う**：main が先に更新されると、デプロイが画像のない状態で始まる。ADR-040 の順序に従い、不採用とした。
- **既存の公開バケットに今すぐ接続する**：本番の公開アセットに書き込むことになる。利用者は Phase 6 まで待つと決めた。
- **CMS から workflow を再実行する（Actions: Write）**：CMS のトークンで workflow を起動できるようになり、権限が広がる。利用者は Read だけと決めた。
- **デプロイ状態を記録して、後から一覧で見られるようにする**：保存先が新たに要る。公開直後に分かれば十分なので、不採用とした。

## Consequences

- `PUBLIC_ASSETS` を宣言するまで、未公開の画像を参照する記事は公開できない。Phase 6 で、公開アセットの配信の Worker 化（ADR-056）とあわせて接続する。
- 利用者は、テスト用と本番の GitHub App に「Actions: Read」を足し、インストール先で権限の変更を承認する必要がある。それまで、デプロイ状態は `unknown` になる。
- 公開アセットの索引（`scope: "public"`）は、CMS がコピーしたものだけを記録する。既存の公開アセットは記録しない。
- コピーと照合は、偽の R2 の単体テストまでで確かめる。実際の R2 での確認は Phase 6 で行う。

## 実装時の追記（2026-12-10）

- 実行の読み取りは、メインのインストール・トークンとは別に `actions: read` だけを絞ったトークンを発行する。付与されていない権限をメインのトークン要求に含めると発行自体が拒否され、記事の読み書きまで止まるためである。その発行が 403・422 で拒否されたら `unknown` とする。
