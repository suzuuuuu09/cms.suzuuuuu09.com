# ADR-059: GitHub上の記事ストアとリビジョンの契約

## Status

Accepted（下書きの作成・保存・読み取りと、下書きの版番号の中身は [ADR-124](124-drafts-in-d1.md) で置き換えた。2027-01-02 に本番を切り替え済み）

## Date

2026-12-06

## Context

Phase 0〜2 の API は、`CmsApiHandlers` の実装としてモックストアだけを持っていた。リビジョンは不透明な文字列で、モックでは不一致を `REVISION_CONFLICT`（409）で拒否していた。Phase 3 では記事を GitHub から読み、下書きブランチに保存する。

ref の操作規則は決まっている。下書きライフサイクルの空コミット・ref 名・`updateRefs` のエラー時の判定は [ADR-055](055-draft-and-history-refs.md)、履歴 ref を REST で読むことは [ADR-057](057-history-refs-over-rest.md) で決めた。一方で、次のことは決まっていなかった。

- リビジョンの中身（[ADR-047](047-cli-design.md) は「GitコミットSHAと下書き状態に基づく不透明な文字列」とだけ定める）
- 下書きブランチを作る時点と、コミットの作り方
- 変更元（Web UI・CLI）の記録方法（[ADR-045](045-history-and-settings.md)）
- GitHub の障害・設定誤りを API がどう返すか
- テストで GitHub をどう置き換えるか

## Decision

### リビジョン

- 下書きがある記事は `v1:d:<下書き ref の先頭コミットの OID>`、main にしかない記事は `v1:m:<main 上のファイルの blob OID>` とする。クライアントは中身を解釈しない。
- main のコミット OID は使わない。使うと、別の記事を公開しただけで無関係の記事の保存が拒否される。
- 下書きのリビジョンは ADR-055 の空コミットによりライフサイクルごとに異なるので、公開・破棄の後に作り直した下書きへ古いリビジョンで保存しても拒否される。

### 下書きの作成と保存

- 下書きブランチは、変更を含む最初の保存で作る。記事を開いただけ、または変更なしの保存では作らない（ADR-047）。
- 最初の保存では、リビジョンの blob を読んだ main のコミットを親として、ADR-055 の空コミットと内容のコミットを続けて作り、`updateRefs` に `beforeOid` として zero OID を渡して下書き ref を作る。新規作成も同じ流れで、親は最新の main とする。（作成後に main を読み直し、記事が変わっていれば取り消すことを [ADR-101](101-first-save-race.md) で追加した）
- 2回目以降は、下書きの先頭を親として内容のコミットを作り、`beforeOid` に先頭の OID を渡す。
- コミットは REST の Git Data API で作る。tree は `base_tree` と内容を直接指定して作り（blob の作成を省く）、続けて commit を作る。ref は GraphQL の `updateRefs` だけで更新する。
- 保存した本文・Frontmatter が現在の内容と同じなら、リビジョンを検証したうえで現在のスナップショットを返し、コミットしない（ADR-047）。
- 内容のコミットのメッセージにトレーラー `CMS-Actor: web|cli` を付ける。値は API が認証した `principal.actor` から入れる（ADR-045）。author は GitHub App の既定のままとする。
- 記事ファイルは `---` の行で Frontmatter と本文に分け、保存時は同じ形で結合する。Frontmatter がないファイルは本文だけとして扱い、そのまま書き戻す。CRLF のファイルは分割の前に LF へ正規化する（ADR-050 と同じ扱い。正規化しないと YAML を本文と取り違え、Frontmatter の編集で2つ目のブロックができる）。

### 一覧と取得

- 一覧は、main の先頭コミットを GraphQL で取得し、そのコミット OID を指定して `blog/`・`product/`・管理対象の固定ページを GraphQL の1クエリで本文ごと取得し（`main` という名前で読むと、取得中に main が進んだとき別々のコミットのファイルが混ざるため2クエリに分ける）、下書き ref を REST の `matching-refs/heads/draft/` で取得し、下書きの本文を GraphQL の1クエリでまとめて取得する。キャッシュは持たない。
- 公開状態は main の Frontmatter から決める。main にない記事は `draft`、`isPublish: true` なら `published`、`publishedOnce: true` なら `unpublished`、それ以外は `draft`。下書きは公開状態を変えない。
- 更新日時は、下書きがあれば先頭コミットの日時、main にしかなければ Frontmatter の `updateDate`・`publishDate`、どちらもなければ main の先頭コミットの日時とする。ファイルごとのコミット履歴は読まない。
- `Commit.file(path:)` は、パスがない場合に NOT_FOUND のエラーを返す（2026-12-06 にテストリポジトリで確認）。この場合はファイルがないものとして扱う。下書きにファイルがない場合（削除の途中）は、main の記事を表示する。

### エラーと再送

| 状態 | API の応答 |
| --- | --- |
| ADR-055 の表で「競合」 | 409 `REVISION_CONFLICT`。再送しない |
| ADR-055 の表で「すべて `beforeOid` のまま」 | API 内で1秒・2秒空けて最大2回再送し、それでも失敗したら 503 `UPSTREAM_UNAVAILABLE` |
| GitHub の 5xx、429、`x-ratelimit-remaining: 0` か `Retry-After` を伴う 403、GraphQL の `RATE_LIMITED`、通信エラー、10秒の応答期限切れ | 503 `UPSTREAM_UNAVAILABLE`。`Retry-After`・`x-ratelimit-reset` から待ち時間が分かれば `details.retryAfterSeconds` に入れる |
| 上の行に当たらない 4xx（鍵・権限・リポジトリの誤り）と、それ以外の GraphQL のエラー | 500 `UPSTREAM_MISCONFIGURED` |
| GitHub への公開 | 501 `NOT_IMPLEMENTED`（Phase 5 で実装する） |

API 内の再送を少なくするのは、Workers のリクエストを長く占有しないため。それ以上は 30 秒ごとの自動保存とクライアントの再試行に任せる。

### 認証情報と切り替え

- `GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY`・`GITHUB_CONTENT_OWNER`・`GITHUB_CONTENT_REPO` がすべて設定されていれば GitHub のストアを使い、どれも設定されていなければモックを使う。一部だけ設定されている場合は、黙ってモックに切り替えず `UPSTREAM_MISCONFIGURED` を返す。（本番ビルドではすべて必須で、どれも未設定の場合も 500 `UPSTREAM_MISCONFIGURED` で止めることを [ADR-107](107-fail-closed-production-config.md) で定めた）
- 秘密鍵は PKCS#8 の PEM で渡す。GitHub が発行する PKCS#1 の鍵は Workers の WebCrypto で読めないため、登録前に1回変換する。
- installation token は Worker インスタンスのメモリに、有効期限の5分前までキャッシュする。KV や Durable Object には保存しない（費用が増えず、トークンを永続化しない）。トークンの権限は ADR-038 の Contents write・Metadata read に絞って発行する。
- 書き込み（tree・commit・`updateRefs`）は、GitHub の求める1秒以上の間隔を空けて1件ずつ送る。この間隔は Worker インスタンスの中でだけ守られる。

### テスト

- `GitHubGateway`（ref・ファイルの読み取り、コミットの作成、`updateRefs`）を GitHub との境界とする。単体テストでは、PoC で確かめた挙動（内容が同じなら OID が同じ、条件付きで全件か0件の `updateRefs`、理由を区別できない拒否）だけを再現したメモリ上の偽物を使う。
- HTTP の実装は、PoC 用のテストリポジトリに対する結合テスト（`apps/cms/tests/github-article-store.integration.test.ts`）を手動で実行して確かめる。資格情報がなければスキップされる。

## Alternatives Considered

- **リビジョンに main のコミット OID を含める**：記事と無関係な公開で保存が拒否される。
- **GraphQL の `createCommitOnBranch` で保存する**：1リクエストで済むが `refs/heads` にしか書けず、ライフサイクルの開始・終了で複数の ref を同時に更新できない。結局 `updateRefs` と併用することになり、エラー時の判定が2種類になる。
- **記事を開いた時点で下書きブランチを作る**：変更なしの下書きブランチが残り、ADR-047 に反する。
- **偽 GitHub を HTTP の層に置く**：リクエストの形まで検査できるが、REST と GraphQL の応答を再現する手間が大きい。形の検査は結合テストで足りる。
- **installation token を KV に保存してインスタンス間で共有する**：トークンの取得回数は減るが、トークンを永続化することになり、KV の無料枠も消費する。

## Consequences

- 保存1回につき書き込みが最大4回（下書きの作成時は空コミット・tree・commit・`updateRefs`）あり、間隔を空けるので数秒かかる。30 秒ごとの自動保存では問題にならない。
- 一覧のたびに全記事の本文を読む。記事数が増えて遅くなれば、キャッシュや索引を検討する。
- 書き込みの間隔は Worker インスタンスごとにしか守られない。複数のインスタンスが同時に書き込むと間隔が1秒を切り得る。
- main の記事の更新日時は Frontmatter 由来で、実際の最終コミットとずれることがある。
- 結合テストでは新規作成・保存・古いリビジョンの拒否・変更なしの保存を確かめた。main にある記事を初めて保存する経路は、テストリポジトリに記事がないため単体テストでのみ確かめている。
- Web UI を実際の GitHub につないだ確認は、認証PoCの後に行う（[ADR-058](058-auth-poc-timing.md)）。
