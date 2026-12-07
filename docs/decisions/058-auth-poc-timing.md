# ADR-058: 認証PoCを実環境への接続前に行う

## Status

Accepted

## Date

2026-12-06

## Context

[ADR-047](047-cli-design.md) は「認証PoCを本体実装より先に行う」と定めている。認証PoCは、Cloudflare AccessのWeb UI用・CLI用アプリケーションの分離、CLI用資格情報での禁止操作の拒否、`cloudflared` の非対話動作を確かめるもので、実際のCloudflareアカウントとZero Trust Freeの申し込みを要する。Zero Trust Freeの申し込みでは支払い方法の入力と超過課金への同意を求められるため、[ADR-056](056-zero-cost-configuration.md) はその時点で利用者の承認を得るとしている。

一方、Phase 0 で、認証バイパスなしのJWT検証・`aud`/メール/Origin/ホストの境界・Web/CLIの権限分離をローカルのテスト鍵で検証済みである（[ADR-048](048-phase0-monorepo-and-api-boundary.md)）。Phase 3 の同期・履歴・CLIの最小機能は、モックとテスト用リポジトリで実装・検証できる。ADR-047 のままでは、実環境に依存しないこれらの作業が、実環境の準備と課金に関わる承認を待つことになる。

## Decision

- 認証PoCは、実際のCloudflare環境（Access・本番のGitHub App）へ接続する前に行う。Phase 3 以降の実装は、モックとテスト用リポジトリの範囲で認証PoCより先に進めてよい。
- API認証・認可とオリジン保護は、これまでどおりAPI実装時点から組み込み、ローカルのテスト鍵で検証する。認証PoCで確かめるのは、実環境のAccessと `cloudflared` に依存する部分に限る。
- Zero Trust Freeの申し込みの承認（ADR-056）は、認証PoCの実施時に得る。
- 認証PoCで ADR-047 の設計が成立しなければ、実環境へ接続する前に認証設計を再検討し、権限を弱めない。それまでに実装した部分は、再検討の結果に合わせて直す。

ADR-047 のそれ以外の決定は変えない。

（実施時期は [ADR-062](062-early-access-and-deploy.md) で「CLI の最小機能の前」に具体化した）

## Alternatives Considered

- **ADR-047 のまま、本体実装より先に認証PoCを行う**：設計が成立しない場合の手戻りは最小になるが、実環境に依存しない Phase 3 の作業まで、実環境の準備と課金に関わる承認を待つことになる。ローカルのJWT境界は検証済みで、認証PoCで分かるのは Access と `cloudflared` の挙動に限られるため、待つ利点は小さい。
- **認証PoCを本番接続（Phase 6）の直前まで延ばす**：手戻りが Phase 3〜5 全体に及び得る。テスト用リポジトリを超えて実際のGitHub Appや Access に接続する最初の時点で行えば十分である。

## Consequences

- Phase 3 をモックとテスト用リポジトリで先に進められる。
- 認証PoCで ADR-047 の設計が成立しなかった場合、API の認証まわりに手戻りが出る。ローカルで検証済みの境界（JWT検証・Web/CLIの権限分離）は残るので、手戻りは Access のアプリケーション構成と `cloudflared` との連携に集中する見込み。
