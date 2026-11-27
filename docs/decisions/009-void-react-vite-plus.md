# ADR-009: Void・React・Vite+の採用

## Status

Superseded by [ADR-37](037-platform-and-scope.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

CMSはCloudflare Workersに配置する（ADR-008）。認証済みの個人向け編集画面が中心であり、SEO目的のSSRやRSCは必須ではない。GitHubと既存R2を扱うAPI、Markdown編集、型安全な開発環境が必要である。フレームワークの候補比較では、Vite+を共通の開発ツールチェーンとして検討した。

## Decision

Voidを採用し、React・TypeScript・Vite+を組み合わせる。パッケージ管理はpnpmとする。既存R2の利用とCloudflare Accessによる認証を維持し、不要なDBやVoid独自認証は導入しない。Cloudflareアカウントへの直接デプロイを基本方針とする。エディターやUIライブラリ、個別のビルド設定はこのADRでは決めない。

## Alternatives Considered

- React + Hono：構成が単純で成熟しており、自由度が高い。一方、ルーティングやリソース連携の組み立てが必要になる。比較時の推奨候補であったが、利用者はVoidを選択した。
- TanStack Start：型安全なルーティングとServer Functionsが利点。今回の編集中心のCMSではフルスタック描画機能が必須ではない。
- Vike + React + Hono：柔軟な描画方式を選べるが、構成の組み立てが増える。
- RedwoodSDK：Cloudflare特化という利点があるが、今回のCMSではRSCの必要性が低い。
- Astro、React Router、Vinext、SvelteKit、Nuxt、SolidStart等も比較した。既存のReact資産との親和性、Cloudflareとの統合、編集画面中心の構成を重視した。

## Consequences

- VoidのCloudflare連携、ルーティング、型付きAPIなどを活用できる可能性がある。
- Vite+によるビルド・lint・format・testの統合を活用する。具体的な設定は初期化後に確認する。
- Voidへの依存とフレームワークの成熟度に伴う変更リスクを受け入れる。既存R2の指定、Accessの認証境界、Vite+・pnpmとの互換性は実際のビルドとデプロイで検証する。
- 既存ポートフォリオのMarkdownパイプラインをVoid上でそのまま実行できるという保証はない。ブラウザ／Workers／必要な別処理の分離は引き続き検討する。
- アプリケーション初期化、依存追加、インフラ設定は未実施。

## References

- [Void](https://void.cloud/)
- [Cloudflare Workers](https://developers.cloudflare.com/workers/)
- [Vite+](https://viteplus.dev/)
