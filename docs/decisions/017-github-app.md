# ADR-017: GitHub AppによるAPI認証

## Status

Superseded by [ADR-38](038-authentication-and-security.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

CMSは非公開のportfolio-contentリポジトリに対して記事の取得、保存、ブランチ操作、公開処理を行う。個人専用のCMSへのログインにはCloudflare Accessを採用済み（ADR-006）。GitHub APIの権限をCMSの利用者認証から分離し、長期間の運用で固定トークンの管理負担を抑えたい。

## Decision

CMS専用のGitHub Appを使用し、portfolio-contentのみにインストールする。初期権限はContentsの読み書き（および必須のMetadata読み取り）とする。追加権限は実際の公開方式等で必要になった場合のみ検討する。

秘密鍵はWorkers Secretsに保存し、サーバー側でJWTを生成して有効期限1時間のインストールアクセストークンを取得する。期限に応じて更新し、秘密鍵・トークンをブラウザやログへ出さない。CMSの各APIはCloudflare Accessによる利用者認証・認可を別途実施する。

## Alternatives Considered

- Fine-grained PAT：設定は簡単だが、利用者アカウントへの依存と期限切れ・ローテーションの管理が必要。
- OAuth App：利用者ごとのGitHub認可が必要となるが、本人専用CMSでは既存のAccess認証と役割が重複しやすい。

## Consequences

- リポジトリと操作権限を限定し、短期トークンでAPIを利用できる。
- GitHub Appの登録、インストール、鍵の安全な管理・ローテーション、トークン更新とレート制限への対応が必要。
- PR操作等が必要な場合は対応権限を追加検討する。ワークフロー変更、管理者権限、他リポジトリへのアクセスは初期権限に含めない。
- GitHub App自体は無償で利用可能だがAPI制限はある。ADR-010の費用方針を維持する。
- App登録、インストール、秘密鍵発行、Workers設定、API実装・試験は未実施。

## References

- [GitHub Appのインストールとして認証する](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)
- [GitHub Appの権限選択](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)
- [Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
