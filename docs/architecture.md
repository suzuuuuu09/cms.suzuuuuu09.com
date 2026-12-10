# アーキテクチャ

Phase 0（モノレポ基盤・Void×Hono RPC・ローカルJWT認証境界）実装済み、Phase 1（共通パッケージ `@suzuuuuu09/portfolio-core` 設計・ローカル検証）完了。Phase 2はモックストア上で実装済み・実機確認待ち。Phase 3はGitHub上の記事ストア（[ADR-059](decisions/059-github-article-store.md)）と、自動同期・軽量ポーリング（PR 1）および3-way merge・専用競合解決ビュー（PR 2）（[ADR-060](decisions/060-autosync-polling-and-conflict-resolution.md)）、下書きの破棄・変更履歴・復元（[ADR-061](decisions/061-draft-discard-history-and-restore.md)）、記事の複製（[ADR-063](decisions/063-duplicate-article.md)）、CLIの最小機能（[ADR-064](decisions/064-cli-minimum.md)）を実装・単体/DOMテスト済みで、テスト用リポジトリにつないで公開中。Phase 4はR2の書き込み調整役が実装・デプロイ済み（手元で検証済み、2026-12-09に初回デプロイ済み、ADR-067）で、画像アップロードAPI（`POST /api/assets`、[ADR-068](decisions/068-r2-image-upload.md)）と認証付き取得API（`GET /api/assets`、[ADR-069](decisions/069-r2-asset-download.md)）を偽R2・HTTP・ローカルworkerdでの確認まで実装した。エディターからの画像アップロードUI（選択・貼り付け・ドロップ、ブラウザ変換、進捗・キャンセル・参照挿入。[ADR-070](decisions/070-browser-image-upload-ui.md)）も実装し、2026-12-09に非公開バケット `cms-draft-assets` を作成・`DRAFT_ASSETS` バインディングと Secret の設定・CI デプロイを行い、実ブラウザでの画像アップロード（WebP 変換）と `GET /api/assets` による表示まで確認済みである。公開前プレビューは[ADR-074](decisions/074-preview-in-editor.md)で決定し、DOMテストまで実装し、本番で表示を確認済みである（2026-12-10。スマホでのスクロール・KaTeXフォントの読み込み・端末負荷は未検証）。Phase 5・6は未着手（[実装計画](implementation-plan.md)）。現行ADRは [一覧](decisions/README.md)、機能の範囲は [要件](requirements.md)、正準ドメイン語彙は [GLOSSARY.md](../GLOSSARY.md)、残る検証は [未決定事項](open-questions.md) を参照する。

```mermaid
flowchart TD
    U[PC / スマートフォン] --> A[Cloudflare Access]
    L[外部エージェント / CLI] --> A
    A --> C[CMS / Void / Cloudflare Workers]
    C --> G[GitHub: portfolio-content]
    C --> D[非公開 R2 / 下書き]
    C --> R[既存の公開 R2]
    D -->|公開操作時にコピー| R
    C --> P[共通コンテンツパッケージ]
    G -->|main push| H[GitHub Actions / Deploy Hook]
    H --> S[既存 Astro / Workers Builds]
    P --> S
    R --> S
```

## 責務と境界

| 領域 | 責務・判断 |
| --- | --- |
| CMS | Void + React + TypeScript + Vite+ / pnpm、Cloudflare Workers、予定ドメイン cms.suzuuuuu09.com。[ADR-037](decisions/037-platform-and-scope.md) |
| 認証 | Cloudflare Access、専用GitHub App、Workers Secrets。[ADR-038](decisions/038-authentication-and-security.md) |
| 編集 | CodeMirror 6、Atomic Editor第一候補、shadcn/ui + Tailwind、PC3ペイン・スマホ1ペイン。[ADR-043](decisions/043-editor-and-responsive-ui.md) |
| 下書き | GitHubが正本、記事単位ブランチ、IndexedDB、3-way merge。[ADR-039](decisions/039-draft-sync-and-conflicts.md) |
| 公開 | 明示操作、PRなしSquash相当コミット、既存デプロイ経路、リンク整合。[ADR-040](decisions/040-publication-and-references.md) |
| アセット | ブラウザ変換、非公開下書きR2と既存公開R2。アップロードAPI（Web・CLI共通）は、予約を通したうえで非公開下書きR2へのWebP保存と冪等記録までを実装済みで、取得APIも同じ認証境界を通して保存済み画像を返し、同一オリジンの画像参照でも読める。ブラウザ変換とエディターからのアップロードUI（選択・貼り付け・ドロップ、進捗・キャンセル・再試行、参照挿入）は実装済みで、Web UIでの表示・一覧は後続。[ADR-041](decisions/041-media-storage-and-conversion.md)、[ADR-068](decisions/068-r2-image-upload.md)、[ADR-069](decisions/069-r2-asset-download.md)、[ADR-070](decisions/070-browser-image-upload-ui.md) |
| 共通処理・プレビュー | ポートフォリオ側管理 `@suzuuuuu09/portfolio-core`（`Apache-2.0`、7 exports：`/schema`・`/assets`・`/publication`・`/markdown`・`/browser`・`/styles`・Node用 `/node`）、ブラウザ安全プレビュー。編集画面ヘッダーの切替でその時点の本文を1回だけ描画する公開前プレビューも組み込み済み（本番で表示を確認済み。スマホでのスクロール・KaTeXフォントの読み込み・端末負荷は未検証）。[ADR-042](decisions/042-shared-package-and-preview.md)、[ADR-049](decisions/049-phase1-portfolio-core-design.md)、[ADR-074](decisions/074-preview-in-editor.md) |
| 校正・整形 | Web Worker textlint、保存時CJKスペース整形、URLタイトル取得。[ADR-044](decisions/044-lint-and-link-title.md) |
| 履歴・設定 | 差分閲覧・下書き復元、端末間同期。設定は専用ブランチに保存する。[ADR-045](decisions/045-history-and-settings.md)、[ADR-066](decisions/066-settings-storage.md) |

CLIはTypeScript / Node.js 24 / Hono RPCで実装し（[ADR-064](decisions/064-cli-minimum.md)）、Web UIと共通のAPI（`@cms/api-contract`）を利用する。AccessアプリケーションとJWTのaudで権限を分離し、CLIは下書き編集・画像アップロード・読み取りに限定する。本文のローカル入出力・textlint・画像変換は端末側で行う。GitHubを正本とし、書き込み時のリビジョン不一致は拒否する。[ADR-047](decisions/047-cli-design.md)、[ADR-048](decisions/048-phase0-monorepo-and-api-boundary.md)。

構成はpnpm workspaceモノレポ（`apps/cms`、`packages/api-contract`、`packages/cli`）とし、単一Worker上でVoidが `/api` および `/api/*` を型付きHonoアプリへ委譲する。Web UIは同一オリジン（`cms.suzuuuuu09.com/api/*`）、CLIはCloudflare Free Universal SSLの範囲内の別1階層サブドメイン（暫定 `cms-cli.suzuuuuu09.com/api/*`）から接続する。公開サイトは `suzuuuuu09.com`、既存R2配信は `content.suzuuuuu09.com`。[ADR-048](decisions/048-phase0-monorepo-and-api-boundary.md)。

## 記事ライフサイクル

1. mainを基点に記事用下書きを開始する。既存mainの非公開記事も管理する。
2. IndexedDB・GitHubへ自動保存し、競合は3-way mergeまたは手動解決する。
3. 明示的な公開操作で検証し、参照アセットを公開R2へコピーしてからmainに反映する。
4. GitHub ActionsがDeploy Hookを呼び、Workers Buildsが公開サイトを更新する。main反映と配信成功は別の状態。
5. 未反映変更がなく安全な場合だけ下書きブランチを削除する。履歴保持方式は [ADR-045](decisions/045-history-and-settings.md)・[ADR-055](decisions/055-draft-and-history-refs.md)・[ADR-057](decisions/057-history-refs-over-rest.md) に従う。

正確な保存間隔・公開日・削除条件・メディア設定等は各ADRを正本とする。R2コピーとmain反映は非原子的であり、公開操作後にアセットが先に見える可能性がある。非公開化・削除により既存公開アセットを自動削除しない。
