# ADR-048: Phase 0 モノレポ構成・API境界・認証検証方式

## Status

Accepted

## Date

2026-12-02

## Context

[ADR-037](037-platform-and-scope.md)〜[ADR-045](045-history-and-settings.md)・[ADR-047](047-cli-design.md)で採用したスタック（Void + React + TypeScript + Vite+ + pnpm + Cloudflare Workers、および将来のTypeScript/Bun/Citty/Hono RPCによるCLI）を実装へ移すにあたり、Phase 0で以下を確定させる必要があった。

- サーバー実装をCLIパッケージへ取り込まずにHono RPCの型と契約を共有するリポジトリ構成
- 追加固定費0円（Cloudflare Free Universal SSLの1階層サブドメイン制約）を維持したままWeb UI用とCLI用のCloudflare Accessアプリケーションを分離するAPI配置
- VoidファイルルーティングとHono RPC (`hc<AppType>`) の統合方式
- ローカル開発・自動テスト・本番で分岐を持たないAccess JWT認証とオリジン保護の実装境界
- スラッシュや日本語文字を含み得るリポジトリ相対記事IDの安全なAPI受け渡し方法

## Decision

1. **pnpm workspace モノレポ構成**
   - `pnpm-workspace.yaml` で `apps/*` と `packages/*` を管理する。
   - `apps/cms`（`@cms/web`）：Void (`1.12.2`) + `@void/react` (`1.12.2`) + React 19 + Vite+ (`vite-plus@1.8.0`) + Tailwind CSS v4 + shadcn/ui + Cloudflare Workers API。
   - `packages/api-contract`（`@cms/api-contract`）：Zodスキーマ、エラーコード・エンベロープ、記事IDバリデータ、APIバージョン定数、Honoルートビルダー（`./server`）、型専用Hono RPCクライアント（`./client`）。Void・React・`jose`・Workers固有ランタイムに依存しない。
   - `packages/cli` はPhase 3以降で追加する領域として予約し、Phase 0ではBunランタイムを導入しない。
   - `pnpm-workspace.yaml` の `overrides` で `hono` を `4.13.19`、`vite` を `npm:@voidzero-dev/vite-plus-core@8.3.8001` に統一し、型推論不整合を防ぐ。

2. **API配置とAccessアプリケーション分離**
   - 単一Cloudflare WorkerがWeb UIと `/api/*` の両方を提供する。
   - Web UIは同一オリジン（`cms.suzuuuuu09.com/api/*`）、CLIは別の1階層サブドメイン（暫定 `cms-cli.suzuuuuu09.com/api/*`）で同じ `/api/*` を利用する。
   - これにより、Cloudflare Free Universal SSLの対象範囲（`*.suzuuuuu09.com`）に収めて追加固定費0円を維持したまま、Web用とCLI用のCloudflare Accessアプリケーション（`WEB_ACCESS_AUD` / `CLI_ACCESS_AUD`）とCookie・Origin境界を分離できる。

3. **Void と Hono RPC の統合**
   - Voidは `void.config.ts` で `sourceDir: "src"`、`target: "cloudflare"` を指定し、`src/routes/api/index.ts` と `src/routes/api/[...].ts` のデフォルトハンドラー（`defineHandler`）から `@cms/api-contract/server` を用いて組み立てた単一の型付きHonoアプリへ委譲する。
   - Web UIおよび将来のCLIは `@cms/api-contract/client`（`hc<CmsApiAppType>` の型専用インポート）でAPIを呼び出し、`X-CMS-Client-API-Version` / `X-CMS-API-Version` ヘッダーでAPIバージョン互換性を検証する（不一致時は `426 INCOMPATIBLE_API_VERSION`）。
   - Voidの自動バインディング推論に依存せず、Phase 0ではD1データベースや `void/auth`（Better Auth）を導入しない。

4. **認証バイパスを持たない実JWT検証境界**
   - API本番コードに開発用認証バイパス分岐を設けず、本番・自動テスト・ローカル開発のすべてで `jose` によるJWT署名・`iss`・`exp`・`nbf`・`aud`・許可メールアドレスの検証を実行する（[ADR-038](038-authentication-and-security.md)、[ADR-047](047-cli-design.md)）。
   - 本番は `CF_ACCESS_TEAM_DOMAIN` から公開JWKSを取得する（`CF_ACCESS_TEAM_DOMAIN` と `CF_ACCESS_JWKS_JSON` の同時指定や設定欠損は `500 AUTH_CONFIG_INVALID` でフェイルクローズ）。
   - `cli` トークンは `CF-Access-Jwt-Assertion` ヘッダーのみ受け付け、Cookie単体送信（`401 UNAUTHORIZED`）、`Origin` ヘッダー付き変更リクエスト（`403 ORIGIN_MISMATCH`）、ホスト境界不一致（`403 HOST_AUD_MISMATCH`）、Web限定操作（`POST /api/articles/publish` への `403 FORBIDDEN_FOR_CLI`）をAPI側で拒否する。
   - `web` トークンの状態変更リクエストでは `Origin` と `Sec-Fetch-Site: same-origin` を検証する。
   - ローカル開発では `scripts/dev-auth.mjs` でローカルES256鍵ペアをgit管理外の `.dev-keys/dev-auth.jwk.json` に生成し、公開JWKSのみを `apps/cms/.env` に書き出す（Void 1.12.2は `.dev.vars` や `.env.example` を禁止し、devモードのみ `.env` を読み込む仕様のため）。ブラウザ用ログイン補助 `/__dev/login` は `apps/cms/vite.config.ts` の `apply: "serve"`（`!isPreview`）かつ `configureServer` 内のみに閉じ込め、Worker本番バンドルには含めない。

5. **記事IDのAPI受け渡し方式**
   - リポジトリ相対ファイルパスID（例：`blog/my-post.md`、`about.md`）は `%2F` を含むパスパラメータではなく、読み取り系はクエリパラメータ（`GET /api/articles/item?id=...`）、変更系はJSONボディ（`PATCH /api/articles/item`、`POST /api/articles/publish`）で渡す。
   - `validateArticleId` でトラバーサル（`..`）、バックスラッシュ、制御文字、先頭・末尾スラッシュ、エンコード済み区切り文字（`%2e` / `%2f` / `%5c`）、管理対象外パスを拒否し、既存の日本語・空白を含むファイル名は保持する。

6. **ライセンス方針**
   - （リポジトリの公開範囲は[ADR-051](051-public-cms-repository.md)でPublicに変更。ライセンス設定は維持）ルートおよび各パッケージに `"private": true`、`"license": "UNLICENSED"` を設定し、無料かつパーミッシブなOSS依存を採用する。

## Alternatives Considered

- **単一パッケージ構成またはルート直下アプリ**：CLI追加時にサーバーコードと共有契約の境界が曖昧になりやすいため不採用。
- **2階層サブドメイン（`cli.cms.suzuuuuu09.com`）によるCLI分離**：Cloudflare Free Universal SSLの適用外となり有料証明書や構成追加を要するため不採用。
- **Void標準の個別ルートファイル群 + 独自fetchラッパー**：ADR-047で採用したHono RPCの型安全と乖離するため不採用。
- **開発時の認証バイパスヘッダー／フラグ**：本番コードへのバイパス混入リスクを避けるため不採用。
- **URLエンコード済み記事IDのパスパラメータ受け渡し**：プロキシ・WAF・ルーター間の `%2F` 正規化差異とサブリソース衝突を避けるため不採用。

## Consequences

### Phase 0でローカル検証済みの事項

- `pnpm install` により `hono@4.13.19` と `@voidzero-dev/vite-plus-core@8.3.8001` の単一バージョン解決を確認した。
- `vp build` により Void + `@void/react` + Vite+ + Tailwind CSS v4 + Cloudflare Workers の本番ビルドが通ること、出力の `worker.config.json` に不要なD1/KV/R2/Authバインディングや `.env` 値が含まれないこと、クライアントバンドルにサーバーコードや `/__dev/login` が混入しないことを確認した。
- `vp test run`（`packages/api-contract`・`apps/cms`）および `vp dev` + `workerd` 上での `curl` 疎通試験により、Hono RPC型共有、Web/CLIのJWT権限分離、オリジン保護、ホストと `aud` の結合検査、記事ID検証、APIバージョン不一致（`426`）、楽観的リビジョン競合（`409`）の動作を確認した。
- 導入済み依存のライセンス（`pnpm licenses list --json`）が `MIT`・`Apache-2.0`・`ISC`・`BSD-3-Clause`・`MPL-2.0`（ビルド時依存 `lightningcss`）であることを確認した。

### 未検証のまま残る事項

- 実環境のCloudflare Access（`cloudflared` 非対話動作・別アプリ `aud` 発行・カスタムドメインDNS設定）およびCloudflare Workers本番デプロイ・無料枠使用量。
- GitHub Appインストールトークン・GraphQL `updateRefs` 原子性（Phase 3前PoC）。
- Atomic Editor・日本語IME・モバイルレイアウト（Phase 2）、共通パッケージ（Phase 1）、Bun CLIランタイム実機検証（Phase 3以降）。

## 追記（2026-12-11、#122）

安全なメソッドにも、Web principalに対する `Sec-Fetch-Site` の検査を広げた。
別サイトのページがWeb Cookie付きで `GET /api/link-title` を出させるとWorkerに任意URLを取得させられ、`GET /api/articles/deploy-status` は毎回GitHubトークンを発行するためである。
同一オリジンのGETには `Origin` が付かないため安全なメソッドでは `Origin` を見ず、値が `same-origin` と `none` のどちらでもない明示的なブラウザ読み取りだけを `403 ORIGIN_MISMATCH` で拒否する。
`Sec-Fetch-Site` のないリクエストとCLI principalは従来どおり通し、認証自体は `authenticate` が担う。
