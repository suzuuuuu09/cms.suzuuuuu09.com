# ADR-037: 対象範囲・技術スタック・費用

## Status

Accepted

## Date

2026-11-27

## Context

個人ポートフォリオをObsidianから移行し、PC・スマートフォンから編集・公開する。現行Markdownと公開経路、既存Cloudflare基盤を維持する。

## Decision

- 本人専用Web CMS。汎用CMS・Obsidianとの完全同期は対象外。管理範囲は[要件定義](../requirements.md)に従う。
- リポジトリは `suzuuuuu09/cms.suzuuuuu09.com`（正式名称確認済み。公開範囲は[ADR-051](051-public-cms-repository.md)でPublicに変更）、ドメインは同名を予定。公開サイトとコンテンツリポジトリは分離する。
- Cloudflare Workersへ直接デプロイ。Void + React + TypeScript + Vite+、pnpmを採用。不要なDB・Void独自認証・有料テンプレートは導入しない。認証は[ADR-038](038-authentication-and-security.md)、UIは[ADR-043](043-editor-and-responsive-ui.md)。
- 追加固定費0円を要件とし、従量課金込みの追加費用0円を目指す。無償利用可能な依存を選び、有料プランや新規課金の可能性がある機能は利用者の事前承認を要する。無料枠超過が見込まれる場合は処理削減・実行場所変更・機能制限を優先する。

- 費用が発生しない構成は [ADR-056](056-zero-cost-configuration.md) で決定した。上の「従量課金込みの追加費用0円を目指す」と、Consequences の「請求額0円を保証しない」は ADR-056 で置き換えた。

## Alternatives Considered

PC専用・Obsidian併用はスマホ利用や同期の負担、汎用CMSは不要な抽象化のため不採用。Vercel・自前Nodeは既存Cloudflareとの統合や保守負担で不採用。React+Honoは比較時の推奨だったが利用者はVoidを選択。TanStack Start、Vike、RedwoodSDK等は編集中心の要件・SSR/RSCの不要性から優先しない。有料前提・無承認の無料枠超過は不採用。

## Consequences

Void/Vite+/pnpm・WorkersのCPU/メモリ/Node互換性・R2バインディング・依存ライセンスを検証する。既存サイトとの使用量合算、監視・超過対策が必要。無料枠はハード上限とは限らず、契約・使用量未確認のため請求額0円を保証しない。既存ドメイン費用は対象外。同一オリジンAPIは推奨案で未決定。DNS・インフラ・アプリ実装は未実施。

参考：[Void](https://void.cloud/)、[Vite+](https://viteplus.dev/)、[Workers料金](https://developers.cloudflare.com/workers/platform/pricing/)、[R2料金](https://developers.cloudflare.com/r2/pricing/)、[Zero Trust](https://www.cloudflare.com/plans/zero-trust-services/)、[GitHub料金](https://github.com/pricing)、[npm料金](https://www.npmjs.com/products)。

## 統合元

[ADR-001](001-personal-web-cms.md)、[ADR-007](007-private-repository.md)、[ADR-008](008-cloudflare-workers.md)、[ADR-009](009-void-react-vite-plus.md)、[ADR-010](010-zero-additional-cost.md)。旧ADRは判断履歴として保持する。
