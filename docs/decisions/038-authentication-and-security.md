# ADR-038: 認証・API権限・秘密情報管理

## Status

Accepted

## Date

2026-11-27

## Context

本人認証と非公開GitHub・R2の操作権限を分離し、秘密情報をブラウザに渡さない。

## Decision

- Cloudflare Accessで本人のみ認証・認可する。API実装時からオリジン保護を含む認証境界を組み込む。
- CMS専用GitHub Appを `portfolio-content` のみにインストール。Contents読み書き・必須Metadata読み取りを初期権限とし、他リポジトリ・管理者・ワークフロー変更権限を含めない。追加権限は必要性を検証する。
- Workers Secretsの秘密鍵からサーバー側JWTを生成し、有効期限1時間のインストールトークンを取得・更新する。GitHub/R2資格情報をブラウザ、IndexedDB、ログ、一般設定、公開パッケージに含めない。

## Alternatives Considered

独自認証・GitHub OAuthは本人専用用途で役割が重複する。Fine-grained PATはアカウント依存と期限管理の負担が増える。

## Consequences

Accessポリシー、直接アクセス対策、バックエンド認証検証、R2最小権限、鍵ローテーション、API制限、端末上の下書き保護、バックアップを検証する。App登録・鍵発行・設定は未実施。URL取得固有のSSRF対策は[ADR-044](044-lint-and-link-title.md)。

参考：[GitHub App認証](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)、[権限](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)、[Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)。

## 統合元

[ADR-006](006-access-authentication.md)、[ADR-017](017-github-app.md)。旧ADRは判断履歴として保持する。
