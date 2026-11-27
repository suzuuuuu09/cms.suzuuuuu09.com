# ADR-008: Cloudflare WorkersによるCMSのホスティング

## Status

Superseded by [ADR-37](037-platform-and-scope.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

CMSは個人専用Webアプリであり、既存の公開サイトはCloudflare Workers Buildsを使用し、アセットはR2で配信している。認証にはCloudflare Accessを採用済み（ADR-006）。GitHubへの保存とR2へのアクセスを必要とする一方、動画変換はブラウザで実行する方針である。

## Decision

CMSのホスティング先にCloudflare Workersを採用する。GitHub・R2への権限付き操作はサーバー側で行う。画像・動画変換や校正・描画処理は実行環境の制約に応じて分離し、具体的な構成は別途決定する。既存のポートフォリオの公開経路は維持する。

## Alternatives Considered

- Vercel：Webアプリのホスティングが可能だが、既存のCloudflare認証・R2との統合に別基盤を導入する必要がある。
- 自前のNode.jsサーバー：Node依存ライブラリを実行しやすいが、サーバーの保守・更新・監視の負担が増える。

## Consequences

- 既存のCloudflare基盤を活用できる。R2のバインディング利用を検討できる。
- WorkersのCPU・メモリ・Node互換性の制約に留意する。
- 現行AstroのMarkdown描画処理（Mermaid、Expressive Code等）をそのまま実行できるとは限らない。公開前プレビューの忠実度、textlintの実行場所、アップロード方法を実装前に検証する。
- ホスティング先の決定はフレームワーク選定、費用・プラン、DNS設定やデプロイ完了を意味しない。
