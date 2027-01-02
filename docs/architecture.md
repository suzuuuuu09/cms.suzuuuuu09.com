# アーキテクチャ

進捗は[実装計画](implementation-plan.md)を正とする。現行ADRは [一覧](decisions/README.md)、機能の範囲は [要件](requirements.md)、正準ドメイン語彙は [GLOSSARY.md](../GLOSSARY.md)、残る検証は [未決定事項](open-questions.md) を参照する。

```mermaid
flowchart TD
    U[PC / スマートフォン] --> A[Cloudflare Access]
    L[外部エージェント / CLI] --> A
    A --> C[CMS / Void / Cloudflare Workers]
    C --> DB[Cloudflare D1 / 下書きと履歴]
    C --> G[GitHub: portfolio-content / main・cms/settings・backup/d1]
    DB -->|1日1回のバックアップ| G
    C --> D[非公開 R2 / 下書きの画像]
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
| 下書き | Cloudflare D1が正本、IndexedDB、3-way merge。1日1回、`portfolio-content` の `backup/d1` ブランチへ書き出す（本番での書き出しは未確認）。[ADR-124](decisions/124-drafts-in-d1.md)、[ADR-125](decisions/125-daily-d1-backup.md)、[ADR-039](decisions/039-draft-sync-and-conflicts.md) |
| 公開 | 明示操作、PRなしSquash相当コミット、既存デプロイ経路、リンク整合。[ADR-040](decisions/040-publication-and-references.md)、[ADR-124](decisions/124-drafts-in-d1.md) |
| アセット | ブラウザ変換、非公開下書きR2と既存公開R2。アップロードAPI（Web・CLI共通）は、予約を通したうえで非公開下書きR2へ保存し冪等に記録する。取得APIも同じ認証境界を通して保存済みのアセットを返し、同一オリジンの画像参照でも読める。エディターからのアップロードUIは、選択・貼り付け・ドロップ、進捗・キャンセル・再試行、参照挿入を受け持つ。実装の進み具合は[実装計画](implementation-plan.md)を参照する。[ADR-041](decisions/041-media-storage-and-conversion.md)、[ADR-068](decisions/068-r2-image-upload.md)、[ADR-069](decisions/069-r2-asset-download.md)、[ADR-070](decisions/070-browser-image-upload-ui.md) |
| 共通処理・プレビュー | ポートフォリオ側管理 `@suzuuuuu09/portfolio-core`（`Apache-2.0`、7 exports：`/schema`・`/assets`・`/publication`・`/markdown`・`/browser`・`/styles`・Node用 `/node`）、ブラウザ安全プレビュー。編集画面ヘッダーの切替でその時点の本文を1回だけ描画する公開前プレビューも組み込み済み（本番で表示を確認済み。スマホでのスクロール・KaTeXフォントの読み込み・端末負荷は未検証）。[ADR-042](decisions/042-shared-package-and-preview.md)、[ADR-049](decisions/049-phase1-portfolio-core-design.md)、[ADR-074](decisions/074-preview-in-editor.md) |
| 校正・整形 | Web Worker textlint、保存時のCJKスペース整形とゼロ幅スペースの削除、URLタイトル取得。[ADR-044](decisions/044-lint-and-link-title.md)、[ADR-075](decisions/075-cjk-spacing-on-manual-save.md)、[ADR-106](decisions/106-spacing-and-spelling-rules.md) |
| 履歴・設定 | 差分閲覧・下書き復元、端末間同期。履歴はD1、設定はGitHubの専用ブランチに保存する。[ADR-124](decisions/124-drafts-in-d1.md)、[ADR-045](decisions/045-history-and-settings.md)、[ADR-066](decisions/066-settings-storage.md) |

CLIはTypeScript / Node.js 24 / Hono RPCで実装し（[ADR-064](decisions/064-cli-minimum.md)）、Web UIと共通のAPI（`@cms/api-contract`）を利用する。AccessアプリケーションとJWTのaudで権限を分離し、CLIは下書き編集・画像アップロード・読み取りに限定する。本文のローカル入出力・textlint・画像変換は端末側で行う。正本はWeb UIと同じく、下書きがD1、公開した記事がGitHubの `main` で、書き込み時のリビジョン不一致は拒否する。[ADR-047](decisions/047-cli-design.md)、[ADR-048](decisions/048-phase0-monorepo-and-api-boundary.md)。

構成はpnpm workspaceモノレポ（`apps/cms`、`packages/api-contract`、`packages/cli`）とし、単一Worker上でVoidが `/api` および `/api/*` を型付きHonoアプリへ委譲する。Web UIは同一オリジン（`cms.suzuuuuu09.com/api/*`）、CLIはCloudflare Free Universal SSLの範囲内の別1階層サブドメイン（暫定 `cms-cli.suzuuuuu09.com/api/*`）から接続する。公開サイトは `suzuuuuu09.com`、既存R2配信は `content.suzuuuuu09.com`。[ADR-048](decisions/048-phase0-monorepo-and-api-boundary.md)。

## 記事ライフサイクル

1. mainを基点に記事用下書きを開始する。既存mainの非公開記事も管理する。
2. IndexedDB・D1へ自動保存し、競合は3-way mergeまたは手動解決する。
3. 明示的な公開操作で検証し、参照アセットを公開R2へコピーしてからmainに反映する。
4. GitHub ActionsがDeploy Hookを呼び、Workers Buildsが公開サイトを更新する。main反映と配信成功は別の状態。
5. mainに反映できたら、下書きがある記事は、最後の本文を履歴に残して下書きを消す。下書きがない記事を削除したときは、削除前の `main` の本文を履歴に残す。D1とGitHubは同時に更新できないので、公開と削除は先にD1の `jobs` へ記録し、片付くまで同じ記事の変更を断る。[ADR-124](decisions/124-drafts-in-d1.md) に従う。

保存先は、D1の `store_state.mode` で切り替わる。本番は `d1` である。下書きと履歴をGitHubに保存する処理（`mode` が `github` のとき）は、戻すときのために[移行手順の段階7](d1-migration.md#段階7片付ける)までコードに残る。GitHubの `draft/` と `refs/history/` は古い控えで、CMSは下書きや履歴として使わない。**`mode` だけを `github` に戻すと、古い下書きが見える。** 戻すときは[GitHubへ戻す手順](d1-migration.md#githubへ戻す手順)に従う。

正確な保存間隔・公開日・削除条件・メディア設定等は各ADRを正本とする。R2コピーとmain反映は非原子的であり、公開操作後にアセットが先に見える可能性がある。非公開化・削除により既存公開アセットを自動削除しない。
