# ADR-006: Cloudflare Accessによる認証

## Status

Superseded by [ADR-38](038-authentication-and-security.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

利用者は本人だけであり、CMSはGitHubの非公開記事およびR2の操作権限を扱う。

## Decision

Cloudflare Accessで本人のみアクセスできるようにする。GitHubとR2の操作資格情報はバックエンドで管理し、ブラウザへ渡さない。

## Alternatives Considered

GitHub OAuthや独自認証でも実現できるが、単一利用者のためにユーザー管理やセッション処理を追加する必要性が低い。

## Consequences

独自認証の負担を減らせる。Accessのポリシー、オリジンへの直接アクセス対策、バックエンドの認証検証と最小権限は具体化が必要。ホスティング先の決定とは分ける。
