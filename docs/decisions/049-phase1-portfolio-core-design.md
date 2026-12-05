# ADR-049: Phase 1 共有パッケージ設計とドメイン分離

## Status

Accepted

## Date

2026-12-02

## Context

[ADR-042](042-shared-package-and-preview.md) で合意した共有パッケージを実装へ移すにあたり、既存の [suzuuuuu09.com](https://github.com/suzuuuuu09/suzuuuuu09.com) と `portfolio-content/scripts/` の実コードを精査した結果、以下の課題・乖離が判明した。

- **スキーマと公開規則の乖離**: `src/content.config.ts` は `astro/zod` に依存し `publishDate` を必須としている一方、`src/lib/publication-rules.cjs` は `publishDate` を任意とし、`publish-toggle.js` が初回公開時に `publishDate` と `publishedOnce: true` を書き込む仕様になっている。また、`about.md`・`profile.md`・`privacy-policy.md` の **固定ページ** はコレクション外で `isPublish`・`slug` を持たない。
- **純粋参照判定の分散**: 記事内 `[[...]]` 参照解決・`![[...]]` メディア抽出・重複 **スラッグ** 検査・JST タイムスタンプ更新が Obsidian スクリプトと `publication-rules.cjs` に分かれている。
- **Node/環境変数結合**: `R2_URL` が `process.env.PUBLIC_R2_URL` に直結しており、`embed-links/processors.ts` が `ogs.ts`（`node:timers/promises`・`open-graph-scraper`・`undici`）を静的 import している。さらに `templates.ts` は外部 `<script>`・`<iframe>`・`onload` 属性を出力するため、そのままではブラウザ上で安全な **公開前プレビュー** ができない。
- **スタイルの Panda CSS 結合**: 既存の記事表示CSSは `panda.config.ts` の `sz.*` セマンティックトークン＋`[data-theme="dark"]` 前提の JS オブジェクトと独立 CSS ファイルに分散しているが、CMS は Tailwind CSS v4＋`.dark` クラスであり Panda CSS を導入しない。
- **配布メタデータ未確定**: パッケージ名・ライセンス・Node 依存の隔離・CJS 互換維持の方針を確定する必要があった。

## Decision

1. **パッケージ識別・ライセンス・配布境界**
   - 共有パッケージ名は `@suzuuuuu09/portfolio-core`（npm 未取得確認済み）、ライセンスは `Apache-2.0` とする（[ADR-048](048-phase0-monorepo-and-api-boundary.md) の CMS 本体非公開 `UNLICENSED` とは独立に公開配布し、既存依存が `MIT`・`ISC`・`BSD-2-Clause` で互換であることを確認）。
   - `suzuuuuu09.com` リポジトリ内の `packages/portfolio-core` で管理し、`files` ホワイトリストを `dist`・`LICENSE`・`README.md` のみに限定する。`pnpm pack` 出力に対して `src/content`・`.obsidian`・`.env`・ソース・テストを含まない自動境界検査を義務付ける（npm 本公開は別途承認後に行う）。

2. **7 つの Subpath Exports による依存隔離（[ADR-042](042-shared-package-and-preview.md) の拡張・更新）**
   - 本 ADR は [ADR-042](042-shared-package-and-preview.md) の 6 export 設計を拡張・更新し、仮名だったパッケージ名・ライセンス確定値および Node 専用 OGP / oEmbed 処理用の `/node` を加えた計 7 つの export に分離する。
     - `/schema`: Astro 非依存の純粋 Zod スキーマ（`zod` のみ）
     - `/assets`: アセット参照正規化と URL 解決（DI ベース、ブラウザ/Workers 互換）
     - `/publication`: 公開前検証・参照抽出・重複スラッグ・JST 遷移計算（ESM + Obsidian 向け CJS 提供）
     - `/markdown`: Node/環境変数/ネットワーク依存を持たない共有 Unified プラグイン群
     - `/browser`: 安全なブラウザ向け **公開前プレビュー** HTML 変換（`renderPreviewHtml`、内部で `createUnifiedEmbedLinks({ safePreview: true })` と HTML5 パーサー＋ホワイトリストサニタイズを使用）
     - `/styles`: Panda CSS 非依存の純粋 CSS（単一正本）
     - `/node`: Node 向け SSRF 対策付き OGP 取得と oEmbed サニタイズ（`open-graph-scraper`・`undici`・`@mixmark-io/domino` を `peerDependencies` に置き、`peerDependenciesMeta` でそれぞれ `optional: true` を宣言）
   - `/node` 以外の 6 export には `node:` 組み込み、`process.env`、`open-graph-scraper`、`undici`、`@mixmark-io/domino` を一切含めない。

3. **2 段階スキーマと固定ページ分離・`publication-rules` 統合**
   - `/schema` で **コレクション記事**（`blog`・`product`）用 **下書き** スキーマ（任意入力の型のみ検査）と **公開済み** スキーマ（`title`・非空 `slug`・有効 `publishDate`・`blog` の `careerDate`/`careerTitle` 対・`product` の空文字を除外した `thumbnail`/非空 `carousel` 排他を必須化）、および **固定ページ** 用スキーマ（`isPublish`/`slug` 不要、任意の `title`/`publishDate`/`updateDate` のみ型検査）を提供する。すべて未知 Frontmatter 項目を保持する（`looseObject`）。
   - `/publication` へ `publication-rules` と公開スクリプトの純粋ロジックを統合し、日時は UTC 環境（Workers）でも狂わないよう既定 `+09:00`（JST）固定・上書き可能とする。既存 `src/lib/publication-rules.cjs` は `/publication` の CJS ビルドへ委譲する薄い互換ラッパーとして残し、`tools/publish-desk` は独自のワークスペース・`moduleResolution: "node"` 構成を壊さないよう引き続き `src/lib/publication-rules.cjs`（`publication-rules.d.cts` 型定義）経由で `/publication` を利用する。

4. **`/assets` の DI 化・`satteri` NAPI/WASM 依存排除・`/browser` プレビューの安全制限**
   - `/assets` は `process.env` を読まず、ベース URL または `resolveAssetUrl` コールバック注入により **公開アセット** と認証付き **未公開アセット** プロキシを切り替え可能とする。
   - Vite+ 実バンドル検証で `satteri`（および `satteri-*`）が NAPI-RS の `browser.js` 経由で未導入の `@bruits/satteri-wasm32-wasi` と Node 組み込みを要求することが判明したため、共有パッケージの `/markdown`・`/browser` から `satteri` 系実行時依存を外し、純粋 JS 依存（`katex` `MIT`・`github-slugger` `ISC`・純粋 HAST/MDAST プラグイン）で出力互換を維持する構成に置き換える。
   - `/browser` の **公開前プレビュー** は明示的な `resolveAssetUrl` または `assetBaseUrl` の指定を必須として下書きからの公開 R2 誤フォールバックを防ぎ、外部への自動 fetch を一切行わない（リンクカードはタイトル／ホスト名のみのフォールバックカード表示とし、注入された `resolveAssetUrl` / `assetBaseUrl` 範囲外の外部メディア `src`・`poster` も除去する）。さらに HTML5 パーサー＋ホワイトリスト方式（`rehype-raw` + `rehype-sanitize`）で、埋め込み・Raw HTML を問わず `<script>`・`<iframe>`・`<object>`・`<embed>`・`<noscript>`・`<template>`・`<style>`・`<textarea>`・`<link>`・`<meta>`・`<base>`・SVG SMIL・インライン `on*` 属性・危険 URI を出力・残存させない。`rehype-mermaid`（Playwright）と `astro-expressive-code` は Phase 1 では言語クラス付きコードブロックおよび `data-preview-fallback="mermaid"` 属性出力にとどめ、クライアント側描画は後続フェーズの検証項目として分離する。

5. **`/styles` の純粋 CSS 単一正本化**
   - 記事本文・埋め込み・コールアウトのスタイルを Panda CSS 非依存の純粋 CSS（`.markdown-content` スコープ、CSS カスタムプロパティ、`[data-theme="dark"]` と `.dark` 両対応、システムフォントフォールバック付き）として `/styles` から配布する。
   - `suzuuuuu09.com` 側の `src/styles/global.css` も `@suzuuuuu09/portfolio-core/styles` を読み込む形に置き換え、重複する Panda CSS 定義ファイルを削除して単一正本化する。

## Alternatives Considered

- **MIT ライセンス採用**: 既存 `@suzuuuuu09/astro-iconify` との統一案もあったが、特許条項の明示を含め利用者指定により `Apache-2.0` を採用。
- **Panda CSS 定義と互換 CSS の並存管理**: `suzuuuuu09.com` 側を触らない利点はあるが、スタイル変更のたびに表示乖離が生じるため単一正本化を選択。
- **Preview 時も外部 fetch / `<script>` 埋め込みを許可する方式**: 下書き内 URL の外部リークや XSS・端末負荷リスクがあるため、`renderPreviewHtml`（`createUnifiedEmbedLinks({ safePreview: true })` と HTML5 ホワイトリストサニタイズによる非実行出力）を選択。

## Consequences

- `suzuuuuu09.com` 側の分離 worktree（`feat/portfolio-core`）で `packages/portfolio-core` 単体テスト・サイト回帰テスト・`tools/publish-desk` 検査・Panda CSS ビルド・公開境界テスト・`pnpm pack` 検査が通る単一ソースが確立した。あわせて `package-contract.test.ts` で `/node` 以外の全ビルド生成物（`dist/schema`・`dist/assets`・`dist/publication`・`dist/cjs/publication`・`dist/markdown`・`dist/browser`）をツリーシェイク前の状態で直接走査し、Node 組み込み／`process.env`／OGP／`undici`／domino／`satteri` 混入ゼロを検証した。なお、ローカルに Playwright Chromium バイナリがない環境では `scripts/build.mjs --check` の全記事 Astro ビルド自体は未完了だが、Vite + `@pandacss/dev/postcss` による `src/styles/global.css` コンパイルは検証済み。
- `cms.suzuuuuu09.com` 側の `scripts/verify-portfolio-core.mjs` により、パック済み `.tgz` を用いて strict `tsc`（`/node` を含む型検証）・ランタイム動作・Vite+ 本番ブラウザバンドル（entry が参照する `/schema`・`/assets`・`/publication`・`/markdown`・`/browser`・`/styles` 経路での Tailwind CSS v4 統合および Node 組み込み／`process.env`／OGP／`undici`／domino／`satteri` 混入ゼロ）・Workers 向け Vite+ バンドルの検証を実施した。Workers 向け entry は `/schema`・`/assets`・`/publication` を import し、`workerd` 条件での解決と生成物内の `node:` 混入ゼロを検査する。entry の `fetch()` スモークは、検証用ワークスペースに導入した Miniflare（`5.20261123.1-beta`、同梱 `workerd` `1.20261123.1`。CMS のロックファイルに `@cloudflare/vite-plugin` 経由で既に入っている組み合わせ）でローカルの `workerd` を起動して実行する。`compatibilityDate` は `apps/cms` と同じ `2026-02-24` とし、`nodejs_compat` を付けずに `/schema`・`/assets`・`/publication` の結果を検証する（2026-12-06、`suzuuuuu09.com` の `origin/feat/portfolio-core` `4a3b225` から pack した tarball で合格）。Cloudflare 上へのデプロイ環境での実行は未検証である。また `/markdown`・`/browser` はブラウザバンドルで検証し、Workers 向けバンドルの対象には含めない。
- 本番サイトでの高機能コードブロック（Expressive Code）や SVG Mermaid とは Phase 1 の **公開前プレビュー** 上で表示差が生じるため、Phase 2 以降でクライアント描画の必要性と端末負荷を再評価する。
- npm Registry への本公開、および CMS 本体（`apps/cms`）への組み込みは Phase 1 完了後の承認・Phase 2 以降で実施する。
