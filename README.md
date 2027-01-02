# cms.suzuuuuu09.com

個人ポートフォリオ `suzuuuuu09.com` のブログ・作品・固定ページを、PCとスマートフォンから編集・公開する自分専用CMS。外部コーディングエージェントからの編集にはCLIを提供する。Obsidianからの移行を目的とし、既存のMarkdown資産と公開経路を維持する。

## リポジトリとドメイン

- リポジトリ：`suzuuuuu09/cms.suzuuuuu09.com`（Public）
- CMS用ドメイン：`cms.suzuuuuu09.com`
- CLI API用ドメイン：`cms-cli.suzuuuuu09.com`（同一Worker上の別Accessアプリ境界）

## 開発状況

進捗は[実装計画](docs/implementation-plan.md)を正とする。

- 編集画面は `pnpm dev` 後に `http://localhost:5173/edit` で開く（`/` へのアクセスは `/edit` へリダイレクトする）。入力停止0.3秒後に未同期の変更をIndexedDBへ保存し、開き直したときに再開する（[ADR-039](docs/decisions/039-draft-sync-and-conflicts.md)、[ADR-127](docs/decisions/127-one-second-autosave-and-web-locks.md)）。
- 本番の下書きと履歴の正本はCloudflare D1、公開した記事の正本はGitHub（`portfolio-content`）の `main` である（[ADR-124](docs/decisions/124-drafts-in-d1.md)）。
- 実記事での往復テスト（本文とFrontmatter）と、実記事IDからの下書き・履歴ref名の検査（ADR-055）は `CMS_EDITOR_POC_CONTENT_DIR=/path/to/portfolio-content pnpm test` で実行する（実記事はコミットしない）。
- `GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY`（PKCS#8 PEM。GitHubが発行するPKCS#1の鍵は `openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem` で変換する）・`GITHUB_CONTENT_OWNER`・`GITHUB_CONTENT_REPO` をすべて設定すると、GitHubとD1（`DRAFTS_DB`）を使う。下書きの保存先はD1の `store_state.mode` で決まり、本番は `d1` である。ローカル開発（`vp dev`）に限り、どれも設定しなければモックを使う。本番ビルドでは4つすべて（および `WEB_ALLOWED_HOST`・`CLI_ALLOWED_HOST`）と、D1の `DRAFTS_DB` バインディングが必須で、欠けると500で止まる（[ADR-107](docs/decisions/107-fail-closed-production-config.md)）。PoC用テストリポジトリへの結合テストは、`.env` に `POC_GITHUB_APP_ID`・`POC_GITHUB_APP_KEY`・`POC_GITHUB_OWNER`・`POC_GITHUB_REPO` の参照を置いて `op run --env-file=.env -- pnpm test github-article-store.integration` で実行する（資格情報がなければスキップされる。`portfolio-content` には向けない）。公開のケースは実行ごとに一意な記事IDを使い、公開と削除でテスト用リポジトリのmainを進める（巻き戻しはしない）。
- `DRAFT_ASSETS` バインディングがない環境では503になる。エディターからの画像アップロードUIでは、バインディングがない環境では保存先未設定の理由を表示する。
- `PUBLIC_ASSETS` バインディングがある場合だけ、公開時に参照画像を非公開バケットから公開バケットへコピーする（[ADR-083](docs/decisions/083-publication-assets-and-deploy-status.md)）。`void.config.ts` では公開バケット `portfolio-content` への `PUBLIC_ASSETS` バインディングを宣言している（Phase 6 の手順6-3）。バインディングがある環境では、どちらのバケットにもない画像を参照すると422（`MISSING_ASSETS`、`details.keys`）になる。バインディングがない環境では、非公開バケットにだけある画像を参照する記事の公開は503になり、非公開バケットにない画像は既存の公開アセットとみなして検査しない。
- デプロイ状態の表示にはGitHub Appの「Actions: Read」権限が要る（[ADR-083](docs/decisions/083-publication-assets-and-deploy-status.md)）。権限がない間は状態が `unknown` になる。再試行はGitHubの画面で行い、「Actions: Write」は足さない。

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

# 指定したファイルのミューテーションテスト（ソースは書き換えない）
pnpm exec mutator --include 'packages/api-contract/src/article-references.ts' --typecheck-tsconfig packages/api-contract/tsconfig.json

# Phase 1 共通パッケージ tarball のローカル結合検証（pack 済み .tgz を指定）
node scripts/verify-portfolio-core.mjs /path/to/suzuuuuu09-portfolio-core-0.1.0.tgz
```

ローカル開発時にブラウザで動作を確認する場合は、`pnpm dev` 起動後に `http://localhost:5173/__dev/login` へアクセスすると、ローカル鍵で署名したWeb用JWTが `CF_Authorization` Cookie に設定される（`/__dev/login` は開発サーバー専用ミドルウェアであり、本番ビルドのWorkerには含まれない）。

## CLI

`cloudflared` が必要。次のコマンドで `~/.local/bin/cms` に入れる。更新するときも同じコマンドを使う。`install:local` は `cms` 本体に加えて、校正用の textlint ワーカーと辞書も `~/.local/share/cms/textlint/`（`XDG_DATA_HOME` があればその下の `cms/textlint/`）に置く。

```bash
pnpm --filter @cms/cli install:local
cms doctor                                       # 必要なツール・ログイン・設定の対応を確認する
```

```bash
cms auth login                                   # ブラウザで承認する
cms article list --query nix --json
cms article get blog/example.md --json           # revision を控える
cms article get blog/example.md --output body.md # 本文だけを新しいファイルに書き出す
cms article update blog/example.md --revision <値> --file body.md
cms --version                                            # バージョンとドキュメントへの案内を表示する
```

CLIが変えるのは下書きだけで、公開・削除・改名・履歴の操作はできない。ほかのコマンドとオプションは `cms --help` と `cms article update --help` などで確認する。詳しい説明は同梱ドキュメント（`cms docs list` / `cms docs show <topic>`）にあります。共通の Agent Skill は `packages/cli/skill/cms/SKILL.md` に置いてあり、利用しているエージェントの skill ディレクトリへの配置は利用者が行います（CLI からグローバルな skill ディレクトリへは配置しません）。

## ワークスペース構成

- `apps/cms`（`@cms/web`）：Void + `@void/react` + Tailwind CSS v4 + shadcn/ui + Workers API（`/api/*`）
- `apps/public-assets`（`@cms/public-assets`）：公開アセット配信Worker（[ADR-084](docs/decisions/084-public-asset-worker.md)）。公開バケット（バインディング `PUBLIC_ASSETS`）のオブジェクトをCache API経由で配信し、1リクエストあたりのR2読み取りを `get` 1回までに抑える。デプロイは手動で `pnpm --filter @cms/public-assets run deploy`（Wrangler、`wrangler.jsonc`）を実行する。Worker のドメインは Workers Custom Domain `content.suzuuuuu09.com`、接続先バケットは `portfolio-content` である。
- `packages/api-contract`（`@cms/api-contract`）：Zodスキーマ・記事ID検証・Honoルートビルダー・型専用Hono RPCクライアント
- `packages/cli`（`@cms/cli`）：記事を検索・取得し、下書きを作成・更新するCLI
- `scripts/dev-auth.mjs`：ローカル検証用ES256鍵ペア生成・テストJWT発行スクリプト
- `scripts/verify-portfolio-core.mjs`：`@suzuuuuu09/portfolio-core` tarball の境界・型・Vite+ブラウザ結合、Workers 向けバンドル静的検査と、ローカル `workerd`（Miniflare、`nodejs_compat` なし）上での `fetch()` スモーク検証スクリプト

公開アセット配信Worker（`apps/public-assets`）のテストは、Miniflare上で実際の配信WorkerとR2・Cache APIを動かし、R2の読み取り回数も数えて確かめる。`pnpm test apps/public-assets/tests/public-assets.test.ts` でこのテストだけを実行でき、`pnpm test` ではほかのテストとあわせて実行される。

## ドキュメント

- [GLOSSARY.md](GLOSSARY.md)：CMS・公開ドメインの正準語彙
- [要件](docs/requirements.md)：利用者・機能・対象外
- [アーキテクチャ](docs/architecture.md)：責務分担と公開フロー
- [既存実装との互換性](docs/compatibility.md)：確認したコードと制約
- [未決定事項](docs/open-questions.md)：保留事項と実装時の検証項目
- [実装計画](docs/implementation-plan.md)：推奨する実装順序と検証条件
- [公開とデプロイの手順](docs/deployment.md)：Accessの設定、初回デプロイ、自動デプロイの開始と停止
- [ADR一覧](docs/decisions/README.md)：設計判断の理由と履歴
- [ゼロから作り直すならどうするか](docs/rebuild-memo.md)：作り直す場合の構成と順番のメモ（決定ではない）
- [下書きをD1へ移す手順](docs/d1-migration.md)：保存先をGitHubからD1へ移す計画と手順（2027-01-02 に本番を切り替え済み。結果、未確認のこと、GitHubへ戻す手順、残る段階6・7）
- [AGENTS.md](AGENTS.md)：開発時のルール

## 関連リポジトリ

- [suzuuuuu09.com](https://github.com/suzuuuuu09/suzuuuuu09.com)：公開サイト・共通パッケージの管理元
- `portfolio-content`：公開する記事（`main`）とCMSの設定の正本。非公開リポジトリ。D1のバックアップを `backup/d1` ブランチに書き出す（本番での最初の書き出しは未確認）。移行前の下書きと履歴の古い控えも残る

## 開発への参加

実装前に要件と未決定事項を確認し、重要な設計変更はADRに記録する。実装変更と関連ドキュメントの更新は同じ変更に含める。
