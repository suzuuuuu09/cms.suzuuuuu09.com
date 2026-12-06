# ADR-060: 自動同期・軽量ポーリング・3-way merge による競合解決

## Status

Accepted

## Date

2026-12-06

## Context

[ADR-039](039-draft-sync-and-conflicts.md)・[ADR-047](047-cli-design.md)・[ADR-059](059-github-article-store.md) で、GitHub を正本とする記事単位の **下書き**、IndexedDB への **未同期の変更** の退避、10 秒を目安としたポーリング、3-way merge、およびリビジョンの契約は決まっていた。一方、[未決定事項](../open-questions.md)（V-03）に残っていた次の点は実装前に確定していなかった。

- 3-way merge に必要な編集開始時の基点（base）をどこに保持するか
- 毎回全記事の本文を読み込む `GET /api/articles` に代わる軽量ポーリングの API 契約と再取得範囲
- 継続入力中の最大待機時間や Frontmatter 不正時・手動保存の振る舞い
- 3-way merge の粒度・採用ライブラリ・自動解決条件と競合解決 UI の方式
- 認証切れ・通信障害・リモート消失・記事切り替え・同一ブラウザの複数タブ編集での **未同期の変更** 保護

## Decision

### 1. 3-way merge の基点（base）の保持

- IndexedDB の **未同期の変更** レコードに、`baseRevision` と並べて編集開始時点の基点本文と Frontmatter（`baseBody`・`baseFrontmatterRaw`）を保持する。
- API に過去リビジョンから本文を取り直すエンドポイントは追加しない。これによりオフライン・モック・GitHub ストアのすべてで同じ方式で 3-way merge を行える。
- Phase 2 で保存済みの旧レコードなど基点テキストが欠けている場合だけ、自動マージを行わず手動の競合解決へフォールバックする。

### 2. 軽量ポーリングと同期状態 API

- `@cms/api-contract` に `GET /api/articles/sync-state`（Web UI・CLI 共通認証）を追加し、不透明なトークン `{ mainVersion: string, drafts: Record<ArticleId, string> }` を返す。
- GitHub ストアは本文を読まずに `refs/heads/main` と `refs/heads/draft/*` の OID だけを取得する（GraphQL 1 クエリを基本とし、100 件超のページングも考慮する）。モックストアも同じ契約を実装する。
- 記事一覧とエディターのポーリングを 1 本に共通化し、既定 10 秒間隔で実行する。非表示タブでは停止し、タブ復帰時に即時再確認する。
- 変化を検知したときは、変化した対象だけを再取得する。
  - 開いている記事の `drafts[記事ID]` が変化：その記事（`GET /api/articles/item`）と一覧（`GET /api/articles`）を再取得する。
  - ほか記事の `drafts` だけ変化：一覧のみ再取得し、開いている記事には触らない。
  - `mainVersion` が変化：一覧を再取得し、開いている記事の `revision` が変わった場合だけ `GET /api/articles/item` を再取得する。
- バックリンク（`GET /api/articles/backlinks`）は毎回全記事を読み込むため自動ポーリング対象から外し、記事を開いたときやバックリンクタブを開いたとき等に限定する。

### 3. 自動保存・手動保存・Frontmatter 検証

- **IndexedDB 保存**：入力停止 500ms 後、かつ継続入力中も最大 5 秒で必ずフラッシュする（`visibilitychange` / `pagehide` 時の即時保存は維持する）。
- **GitHub 自動保存**：入力停止 30 秒後、かつ継続入力中も最大 5 分間隔で送信する。同一記事の保存リクエストは直列 1 本に限り、送信中に入った新しい編集は完了後に次サイクルで送る。
- **Frontmatter が下書き検証エラーのとき**：IndexedDB 保存は継続し、GitHub 自動保存はエラー解消まで一時停止して理由を表示する（30 秒ごとに `422 INVALID_FRONTMATTER` を繰り返さない）。手動保存が実行された場合はエラー箇所を示す。
- **手動保存**：画面の保存ボタンと `Cmd/Ctrl+S` で即時同期を開始する。リモートと差分がなければ通信せず同期済みとして扱う。

### 4. 3-way merge と専用競合解決ビュー

- 3-way merge のライブラリには `node-diff3`（MIT ライセンス、TypeScript 型同梱、ネイティブ ESM）を採用する。導入時に実パッケージのライセンスと Vite+ ブラウザバンドル互換を検証する。
- `body` と `frontmatterRaw` をそれぞれ独立に行単位 diff3 でマージし、次のいずれかに該当する場合は自動解決せず競合解決ビューへ移行する。
  1. `body` または `frontmatterRaw` に競合ハンクがある。
  2. `frontmatterRaw` の行単位マージ結果が YAML としてパースできない、または `checkDraftFrontmatter` の下書き検証エラーになる。
  3. 基点テキスト（`baseBody` / `baseFrontmatterRaw`）が欠損している。
- すべて通って自動マージが成立した場合のみ結果をエディターへ反映し、基点（`baseRevision`・`baseBody`・`baseFrontmatterRaw`）を最新リモートへ更新したうえで通常の **未同期の変更** として GitHub 保存を継続する。
- 競合解決は CodeMirror 本文に `<<<<<<<` マーカーを直接埋め込まず、PC・スマホ両対応の専用競合解決ビュー（本文・Frontmatter の競合ハンクごとに端末側を採用／リモート側を採用／両方残す／手動編集を選択）で行う。解決するまで対象記事の通常編集・GitHub 自動保存・公開を停止する。
- 解決途中の選択・手動編集内容も IndexedDB に保持し、タブを閉じても **再開** できるようにする。
- リモート変更の自動反映および自動マージ反映は、IME 変換中（`view.composing`）であれば確定まで遅延し、反映自体を新規のローカル編集として扱わない。
- 「解決して保存」の送信時にさらにリモートが進んで `409 REVISION_CONFLICT` が返った場合は、解決結果を失わず「解決結果＝端末側、直前のリモート＝基点、さらに新しいリモート＝リモート側」として再び 3-way merge を行う。

### 5. 異常系・記事切り替え・複数タブの保護

- **`401 UNAUTHORIZED`（認証切れ）**：ポーリングと GitHub 自動保存を即時停止し、再ログインを案内する。自分専用 CMS であるため **未同期の変更** は IndexedDB に保持したまま消さず、再ログイン後に同期を再開する。
- **`503 UPSTREAM_UNAVAILABLE`・オフライン**：`details.retryAfterSeconds` があればそれに従い、なければ指数バックオフ（10 秒→20 秒→40 秒→最大 5 分）で再試行する。`online` イベントまたはタブ復帰時にバックオフを解除して即時再確認する。`500 UPSTREAM_MISCONFIGURED` と `426 INCOMPATIBLE_API_VERSION` は自動リトライを止めてエラーを表示する。
- **`404 NOT_FOUND`（別端末での **下書きの破棄**・削除・改名）**：**未同期の変更** がなければ案内を出して一覧へ誘導する。**未同期の変更** がある場合は消さずに自動保存を停止し、「新しい記事（または同 **記事ID**）として再作成」または「端末内の **未同期の変更** を破棄」を選べるようにする。
- **別記事への切り替え**：遷移をブロックせず IndexedDB へ即時フラッシュして許可する（戻ったときに **再開** して同期する）。`beforeunload` の確認ダイアログは出さない。送信中の離脱などでサーバー側の保存が実は成功していた場合（`local.baseRevision !== remote.revision` であっても、端末側の本文・Frontmatter が最新リモートと完全一致するとき）は競合とせず同期済みとみなし、IndexedDB の未同期レコードを消去する。
- **同一ブラウザの複数タブ編集**：`BroadcastChannel` で同じ記事を開いている他タブを検知する。他タブが GitHub 同期に成功したらリビジョンを追従し、他タブで未同期入力が起きたら「別タブで編集中」の警告を出して自タブの自動保存を一時停止し、IndexedDB の無言上書きを防ぐ。

### 6. 実装の段階分割

設計は上記を一括で確定し、実装は次の 2 段階に分けて進める。

1. **PR 1（自動同期・軽量ポーリング・異常系保護）**：`GET /api/articles/sync-state`、IndexedDB 最大 5 秒＋基点保存、GitHub 自動保存（30 秒／最大 5 分・直列・手動保存・422 一時停止）、10 秒ポーリング（一覧・本文自動反映・IME 保護・内容一致時自動解消）、401/503/404 保護、`BroadcastChannel` 複数タブ警告。PR 1 単体では、競合検知時は **未同期の変更** を保護したまま自動保存停止＋競合バナー表示まで実装する。
2. **PR 2（3-way merge・専用競合解決ビュー）**：`node-diff3` 導入、`body`・`frontmatterRaw` 独立の 3-way merge＋YAML/下書き検証、専用競合解決ビュー（PC/スマホ・ハンク単位選択/手動編集・途中状態の IndexedDB 保持）、解決後 `409` 時の再 3-way merge。

## Alternatives Considered

- **過去リビジョン取得 API を新設する**：リビジョン不透明契約に反し、オフライン時のマージやモックストアの過去版保持が必要になる。
- **既存の `GET /api/articles` を長い間隔でポーリングする**：毎回全記事の本文を読み込むため、記事数の増加に伴い GitHub API 負荷と応答時間が膨らむ。
- **CodeMirror 本文にコンフリクトマーカーを埋め込む**：Markdown の見出しやコードブロック・Frontmatter と混ざって構文が壊れやすく、スマホでマーカーを手作業で消す負担が大きい。
- **`@codemirror/merge` や `diff`（jsdiff）、自前 diff3 実装を使う**：`@codemirror/merge` と `diff` は 2-way のみで 3-way merge を直接提供せず、自前実装はエッジケースの保守負担が大きい。
- **認証切れ（`401`）時に端末内レコードを破棄する**：再ログイン前に書きかけの文章を失うリスクが高いため採らない。

## Consequences

- 基点の本文・Frontmatter を IndexedDB に保持するため、未同期記事 1 件あたりの端末保存容量はおおよそ 2 倍になる（同期完了時にレコードは削除される）。
- `node-diff3` は PR 2 の導入時点で実パッケージのライセンス・型・Vite+ ブラウザバンドル互換を検証する。
- 実環境でのポーリングによる GitHub API 消費量（GraphQL レート制限との兼ね合い）、および IME 変換遅延後にカーソル・スクロール位置を保つ挙動は実装・結合時に検証する。
- `BroadcastChannel` が使えない環境や別端末・CLI との同時編集では、API のリビジョン検証（`409 REVISION_CONFLICT`）と 3-way merge が最終防衛線となる。
- 本 ADR のうち PR 1（`GET /api/articles/sync-state`、自動同期・手動保存、10 秒共通ポーリング、IME 変換中保護、401/503/404 保護、`BroadcastChannel` 複数タブ警告）は実装・単体/DOM テスト済みである。PR 2（`node-diff3` 導入・3-way merge・専用競合解決ビュー）の実装はこれから着手する。
