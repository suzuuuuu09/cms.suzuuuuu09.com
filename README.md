# cms.suzuuuuu09.com

個人ポートフォリオ `suzuuuuu09.com` のブログ・作品・固定ページを、PCとスマートフォンから編集・公開する自分専用CMS。外部コーディングエージェントからの編集にはCLIを提供する。Obsidianからの移行を目的とし、既存のMarkdown資産と公開経路を維持する。

## リポジトリとドメイン

- リポジトリ：`suzuuuuu09/cms.suzuuuuu09.com`（Public）
- CMS用ドメイン：`cms.suzuuuuu09.com`
- CLI API用ドメイン：`cms-cli.suzuuuuu09.com`（同一Worker上の別Accessアプリ境界）

## 開発状況

- **Phase 0（ローカル基盤・PoC）完了**：`pnpm` モノレポ（`apps/cms` / `packages/api-contract`）、Void + React + Vite+ + Tailwind CSS v4 + shadcn/ui、Voidから型付きHono RPC（`@cms/api-contract`）へのAPI委譲、認証バイパスなしのCloudflare Access JWT検証・オリジン保護・Web/CLI権限分離を実装し、ローカルビルド・単体テスト・devサーバー疎通を確認済み。
- **Phase 1（共通パッケージ検証）ローカル完了**：`suzuuuuu09.com` 側の分離ブランチで `@suzuuuuu09/portfolio-core`（`Apache-2.0`、7 exports）の切り出し・回帰試験・`pnpm pack` 境界検査を実施し、本リポジトリから `.tgz` を使った Vite+（ブラウザ＋Tailwind CSS v4＋Workers 向けバンドル静的検査とローカル `workerd` 上のスモーク）・strict `tsc` 結合検証を通過済み。Cloudflare 上へのデプロイ環境での実行検証は未実施（[ADR-049](docs/decisions/049-phase1-portfolio-core-design.md)、npm公開は別途承認）。
- **Phase 2 着手**：エディターPoCで原文保持とAndroid実機の日本語入力を確認し、Atomic Editorの採用を決定（[ADR-050](docs/decisions/050-editor-poc-atomic-editor.md)）。編集画面（`pnpm dev` 後に `http://localhost:5173/edit`）は記事一覧とエディターを持ち、入力停止500ms後に未同期の変更をIndexedDBへ保存し、開き直したときに再開する（[ADR-039](docs/decisions/039-draft-sync-and-conflicts.md)）。記事一覧の「新規作成」から blog・product のテンプレートで下書きを作成でき、エディターには本文の文字数・単語数を表示する（[ADR-052](docs/decisions/052-article-template-and-word-count.md)。作成はモックストア上のみ）。画面幅1024px以上では記事一覧（ブログ・作品・固定ページで切り替え）を左ペイン、Frontmatterを右ペインに表示し、それぞれ折りたたんだ状態を端末ごとに記憶する。それより狭い画面では記事一覧をドロワー、Frontmatterを下部シートとして開く。Frontmatterはフォームと YAML 直接編集を切り替えて編集でき、YAML原文のコメント・未知項目を保持する（[ADR-053](docs/decisions/053-frontmatter-raw-and-form.md)）。実記事での往復テスト（本文とFrontmatter）と、実記事IDからの下書き・履歴ref名の検査（ADR-055）は `CMS_EDITOR_POC_CONTENT_DIR=/path/to/portfolio-content pnpm test` で実行する（実記事はコミットしない）。
- **Phase 3 実装済み**：GitHub上の記事ストア（一覧・取得・新規作成・下書きブランチへの保存、リビジョン検証、`updateRefs` の再送と競合判定。[ADR-059](docs/decisions/059-github-article-store.md)）と、Web UIの自動同期・軽量ポーリング（`GET /api/articles/sync-state`、IndexedDB最大5秒と基点保持、GitHub直列自動保存・手動保存、10秒共通ポーリング・IME変換中保護、401/503/404保護、`BroadcastChannel`複数タブ保護）、および端末間の3-way mergeと専用競合解決ビュー（[ADR-060](docs/decisions/060-autosync-polling-and-conflict-resolution.md) PR 1・PR 2）、下書きの破棄・変更履歴・復元（[ADR-061](docs/decisions/061-draft-discard-history-and-restore.md)）、記事の複製（[ADR-063](docs/decisions/063-duplicate-article.md)）、CLIの最小機能（[ADR-064](docs/decisions/064-cli-minimum.md)）を実装した。`GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY`（PKCS#8 PEM。GitHubが発行するPKCS#1の鍵は `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem` で変換する）・`GITHUB_CONTENT_OWNER`・`GITHUB_CONTENT_REPO` をすべて設定するとGitHubを、どれも設定しなければモックを使う。PoC用テストリポジトリへの結合テストは、`.env` に `POC_GITHUB_APP_ID`・`POC_GITHUB_APP_KEY`・`POC_GITHUB_OWNER`・`POC_GITHUB_REPO` の参照を置いて `op run --env-file=.env -- pnpm test github-article-store.integration` で実行する（資格情報がなければスキップされる。`portfolio-content` には向けない）。
- **テスト用リポジトリにつないで公開中**：Cloudflare Accessの内側で動く（[ADR-062](docs/decisions/062-early-access-and-deploy.md)、[手順](docs/deployment.md)）。`portfolio-content` にはつないでいない。
- **Phase 4着手**：R2の書き込み調整役が実装・デプロイ済み（手元で検証済み、2026-12-09に初回デプロイ済み、[ADR-067](docs/decisions/067-r2-write-reservations.md)）。画像（WebP）を非公開R2へアップロードするAPI（`POST /api/assets?articleId=...`、冪等キー付き。[ADR-068](docs/decisions/068-r2-image-upload.md)）と、保存した画像を認証付きで取得するAPI（`GET /api/assets?key=...`、Web・CLI共通。[ADR-069](docs/decisions/069-r2-asset-download.md)）を実装し、偽R2・HTTP・ローカル `workerd` で確認した。エディターからの画像アップロードUI（画像ボタン・貼り付け・ドラッグ＆ドロップ、ブラウザでのWebP変換、進捗・キャンセル・再試行、成功時の `![[ファイル名]]` 挿入。[ADR-070](docs/decisions/070-browser-image-upload-ui.md)）も実装し、偽の変換・送信でのDOMテストで確認した（実際のブラウザでのcanvas変換と実バケットへの保存は未検証で、バインディングがない環境では保存先未設定の理由を表示する）。実バケットは未作成で、`DRAFT_ASSETS` バインディングがない環境では503になる（作成は実機確認時に承認を得てから）。Phase 5・6は未着手。`portfolio-content` への接続、変換設定の画面、Web UIの画像表示の画面、索引と一覧・検索、CLIの画像アップロード・校正・同梱ドキュメントは後続のPRで扱う。

## ローカル開発・検証コマンド

前提：Node.js 24以上、`pnpm` 12以上（`scripts/verify-portfolio-core.mjs` 実行時は `tar` コマンドを使用）。

```bash
# 依存関係のインストール
pnpm install

# 初回のみ：ローカル開発用ES256鍵ペア（.dev-keys/）と apps/cms/.env（公開JWKSのみ）を生成
pnpm dev:setup-auth

# 開発サーバー起動（http://localhost:5173）
pnpm dev

# ローカル確認用JWTを発行（--actor web または cli）
pnpm dev:token --actor web
pnpm dev:token --actor cli

# フォーマット・Lint・型チェック・テスト・本番ビルド
pnpm fmt
pnpm fmt:check
pnpm lint
pnpm check
pnpm typecheck
pnpm test
pnpm build

# Phase 1 共通パッケージ tarball のローカル結合検証（pack 済み .tgz を指定）
node scripts/verify-portfolio-core.mjs /path/to/suzuuuuu09-portfolio-core-0.1.0.tgz
```

ローカル開発時にブラウザで動作を確認する場合は、`pnpm dev` 起動後に `http://localhost:5173/__dev/login` へアクセスすると、ローカル鍵で署名したWeb用JWTが `CF_Authorization` Cookie に設定される（`/__dev/login` は開発サーバー専用ミドルウェアであり、本番ビルドのWorkerには含まれない）。

## CLI

`cloudflared` が必要。次のコマンドで `~/.local/bin/cms` に入れる。更新するときも同じコマンドを使う。`install:local` は `cms` 本体に加えて、校正用の textlint ワーカーと辞書も `~/.local/share/cms/textlint/`（`XDG_DATA_HOME` があればその下の `cms/textlint/`）に置く。

```bash
pnpm --filter @cms/cli install:local
```

```bash
cms auth login                                   # ブラウザで承認する
cms article list --query nix --json
cms article get blog/example.md --json           # revision を控える
cms article get blog/example.md --raw > body.md  # 本文だけを書き出す
cms article update blog/example.md --revision <値> --file body.md
```

CLIが変えるのは下書きだけで、公開・削除・改名・履歴の操作はできない。ほかのコマンドとオプションは `cms --help` と `cms article update --help` などで確認する。詳しい説明は同梱ドキュメント（`cms docs list` / `cms docs show <topic>`）にあります。共通の Agent Skill は `packages/cli/skill/cms/SKILL.md` に置いてあり、利用しているエージェントの skill ディレクトリへの配置は利用者が行います（CLI からグローバルな skill ディレクトリへは配置しません）。

## ワークスペース構成

- `apps/cms`（`@cms/web`）：Void + `@void/react` + Tailwind CSS v4 + shadcn/ui + Workers API（`/api/*`）
- `packages/api-contract`（`@cms/api-contract`）：Zodスキーマ・記事ID検証・Honoルートビルダー・型専用Hono RPCクライアント
- `packages/cli`（`@cms/cli`）：記事を検索・取得し、下書きを作成・更新するCLI
- `scripts/dev-auth.mjs`：ローカル検証用ES256鍵ペア生成・テストJWT発行スクリプト
- `scripts/verify-portfolio-core.mjs`：`@suzuuuuu09/portfolio-core` tarball の境界・型・Vite+ブラウザ結合、Workers 向けバンドル静的検査と、ローカル `workerd`（Miniflare、`nodejs_compat` なし）上での `fetch()` スモーク検証スクリプト

## ドキュメント

- [GLOSSARY.md](GLOSSARY.md)：CMS・公開ドメインの正準語彙
- [要件](docs/requirements.md)：利用者・機能・対象外
- [アーキテクチャ](docs/architecture.md)：責務分担と公開フロー
- [既存実装との互換性](docs/compatibility.md)：確認したコードと制約
- [未決定事項](docs/open-questions.md)：保留事項と実装時の検証項目
- [実装計画](docs/implementation-plan.md)：推奨する実装順序と検証条件
- [公開とデプロイの手順](docs/deployment.md)：Accessの設定、初回デプロイ、自動デプロイの開始と停止
- [ADR一覧](docs/decisions/README.md)：設計判断の理由と履歴
- [AGENTS.md](AGENTS.md)：開発時のルール

## 関連リポジトリ

- [suzuuuuu09.com](https://github.com/suzuuuuu09/suzuuuuu09.com)：公開サイト・共通パッケージの管理元
- `portfolio-content`：非公開コンテンツの正本

## 開発への参加

実装前に要件と未決定事項を確認し、重要な設計変更はADRに記録する。実装変更と関連ドキュメントの更新は同じ変更に含める。
