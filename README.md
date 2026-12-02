# cms.suzuuuuu09.com

個人ポートフォリオ `suzuuuuu09.com` のブログ・作品・固定ページを、PCとスマートフォンから編集・公開する自分専用CMS。外部コーディングエージェントからの編集にはCLIを提供する。Obsidianからの移行を目的とし、既存のMarkdown資産と公開経路を維持する。

## リポジトリとドメイン

- リポジトリ：`suzuuuuu09/cms.suzuuuuu09.com`（Private）
- CMS用ドメイン：`cms.suzuuuuu09.com`（予定）
- CLI API用ドメイン：`cms-cli.suzuuuuu09.com`（予定、同一Worker上の別Accessアプリ境界）

## 開発状況

- **Phase 0（ローカル基盤・PoC）完了**：`pnpm` モノレポ（`apps/cms` / `packages/api-contract`）、Void + React + Vite+ + Tailwind CSS v4 + shadcn/ui、Voidから型付きHono RPC（`@cms/api-contract`）へのAPI委譲、認証バイパスなしのCloudflare Access JWT検証・オリジン保護・Web/CLI権限分離を実装し、ローカルビルド・単体テスト・devサーバー疎通を確認済み。
- **Phase 1〜6・実クラウド連携は未着手**：実Cloudflare Access / `cloudflared` 連携、実GitHub App / GraphQL `updateRefs`、R2実バケット、共通パッケージ統合、エディター本実装、Bun CLI本体はこれから着手する。

## ローカル開発・検証コマンド

前提：Node.js 24以上、`pnpm` 12以上。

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
```

ローカル開発時にブラウザで動作を確認する場合は、`pnpm dev` 起動後に `http://localhost:5173/__dev/login` へアクセスすると、ローカル鍵で署名したWeb用JWTが `CF_Authorization` Cookie に設定される（`/__dev/login` は開発サーバー専用ミドルウェアであり、本番ビルドのWorkerには含まれない）。

## ワークスペース構成

- `apps/cms`（`@cms/web`）：Void + `@void/react` + Tailwind CSS v4 + shadcn/ui + Workers API（`/api/*`）
- `packages/api-contract`（`@cms/api-contract`）：Zodスキーマ・記事ID検証・Honoルートビルダー・型専用Hono RPCクライアント
- `scripts/dev-auth.mjs`：ローカル検証用ES256鍵ペア生成・テストJWT発行スクリプト

## ドキュメント

- [要件](docs/requirements.md)：利用者・機能・対象外
- [アーキテクチャ](docs/architecture.md)：責務分担と公開フロー
- [既存実装との互換性](docs/compatibility.md)：確認したコードと制約
- [未決定事項](docs/open-questions.md)：保留事項と実装時の検証項目
- [実装計画](docs/implementation-plan.md)：推奨する実装順序と検証条件
- [ADR一覧](docs/decisions/README.md)：設計判断の理由と履歴
- [AGENTS.md](AGENTS.md)：開発時のルール

## 関連リポジトリ

- [suzuuuuu09.com](https://github.com/suzuuuuu09/suzuuuuu09.com)：公開サイト・共通パッケージの管理元
- `portfolio-content`：非公開コンテンツの正本

## 開発への参加

実装前に要件と未決定事項を確認し、重要な設計変更はADRに記録する。実装変更と関連ドキュメントの更新は同じ変更に含める。
