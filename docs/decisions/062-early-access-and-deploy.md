# ADR-062: 認証PoCと自動デプロイをCLIの実装前に行う

## Status

Accepted

## Date

2026-12-07

## Context

[ADR-058](058-auth-poc-timing.md) は、認証PoCを実際の Cloudflare 環境へ接続する前に行うと定め、実装計画では Phase 3 の完了後としていた。この順序では、CLI を作り終えてから、認証の前提である `cloudflared` が想定どおりに動かないと分かるおそれがある。また、スマートフォンでの実機確認には、端末から開ける環境が要る。

公開には次の制約がある。

- API は認証のないリクエストを拒否するが、画面の静的ファイルは Cloudflare Access で保護しない限り誰でも開ける。Workers Free の1日10万リクエストは既存サイトと共有している（[ADR-056](056-zero-cost-configuration.md)）。
- Void は、アップロードした版の動作を確かめてから切り替える。確認先の URL を Access で保護している場合は、Access を通る資格情報が要る。
- Cloudflare のトークンには、Worker を新規作成する初回だけ Admin 権限が要る。2回目以降は Editor 権限で足りる。

## Decision

### 順序

復元 → 記事の複製（R-01）→ **認証PoCと自動デプロイ** → CLI の最小機能 → 改名時のリンク更新（R-20）の順に進める。ADR-058 のそれ以外の決定は変えない。

### 公開の手順

1. Zero Trust Free に申し込む。申し込む方針は合意済みだが、直前に最新の条件を調べ、利用者の承認を改めて得る（ADR-056）。
2. `cms.suzuuuuu09.com` と `cms-cli.suzuuuuu09.com`（[ADR-048](048-phase0-monorepo-and-api-boundary.md)）を Access で保護する。
3. 利用者の端末から初回のデプロイを行う。`workers.dev` とプレビュー用の URL は無効にする。
4. 以後は、main の CI（`check`）が通ったら、GitHub Actions から `void deploy` を実行する。`deploy` ブランチは作らない。

Access で保護する前には公開しない。

### 接続先と資格情報

- URL は最初から本番用を使い、記事の保存先はテスト用リポジトリにする。`portfolio-content` には Phase 6 で利用者の承認を得てから接続する。
- 本番へ接続する前に、各端末で CMS のサイトデータを消す。テスト中の **未同期の変更** は同じオリジンの IndexedDB に残り、本番の同じ記事IDの記事に混ざり得るため。
- GitHub に置く Cloudflare のトークンは Editor 権限とする。
- Void の動作確認には、Access の Service Token を使う。デプロイのジョブに `CF_ACCESS_CLIENT_ID`・`CF_ACCESS_CLIENT_SECRET`・`CF_ACCESS_READINESS_ORIGIN` を渡す。[ADR-047](047-cli-design.md) が対象外としたのは CLI の認証での利用で、これには当たらない。
- これらの資格情報は、main からのデプロイでだけ使える GitHub の Secrets に置く。登録は利用者が行う。

### 追記（2026-12-07）：Access の設定と自動デプロイの開始

利用者は最新の条件を確認し、請求額が0ドルであることを条件に、Zero Trust Free への申し込みを承認した。具体的な操作は[公開とデプロイの手順](../deployment.md)にまとめた。

- ログイン方法は Cloudflare アカウントだけにし、自分のアカウントのメンバーに限定する。メールで届くコードは、メールを読める人なら誰でも使えるため採用しない。
- セッションの有効期間は、全体を1か月、Web 用を1週間、CLI 用を24時間とする。CLI のトークンは端末にファイルとして残るため短くする。
- デプロイのジョブは、GitHub の変数 `DEPLOY_ENABLED` が `true` のときだけ動かす。初回のデプロイと資格情報の登録が済む前に、main へのマージで公開が始まるのを防ぐため。
- GitHub に置くトークンには、カスタムドメインの変更に要る Workers Routes の権限を付けない。ドメインを変えるデプロイは利用者の端末から行う。ドメインを変えないデプロイがこの権限で通ることは、認証PoCで確かめる。

### 追記（2026-12-08）：認証PoCの途中結果

- **成立した**：Access の外からは画面・静的ファイル・API のどれも開けない。動作確認用の Service Token では、記事の API が `403` になる。`cloudflared` の認証で CLI 用のホストから記事の一覧を取得でき（テスト用リポジトリの記事は0件）、公開・破棄・復元・複製は `FORBIDDEN_FOR_CLI` で拒否される。トークンがないとき、`cloudflared access token` はブラウザを開かずに終了コード1を返す。
- **未解決**：`cloudflared` は、CLI 用のトークンのほかに、チーム全体のトークン（org token。発行時の有効期間は7日）も端末に保存する。`cloudflared` のコードは、これを同じチームのほかのアプリケーションのトークンにブラウザなしで交換する。端末のファイルを読めるプログラムが Web 用のトークンを得られるなら、CLI の権限の制限（[ADR-047](047-cli-design.md)）を迂回できる。実際に交換できるかを確かめ、できるなら CLI の実装前に対策を決める。
- Cloudflare のアカウント ID は、公開リポジトリに載せず GitHub の Secrets に置く。

## Alternatives Considered

- **復元より先に行う**：実機確認を早く始められるが、実環境がなくても進められる復元が、Zero Trust の準備を待つことになる。
- **Phase 3 の完了後に行う（これまでの計画）**：`cloudflared` の問題が、CLI を作り終えるまで分からない。
- **Workers Builds でデプロイする**：月3,000分の無料枠を既存サイトと分け合う。公開リポジトリの GitHub Actions なら、その枠を使わない。
- **テスト用の別の URL を使う**：サイトデータの混入は避けられるが、本番接続のときに Access の設定を作り直すことになる。

## Consequences

- CLI を、確認済みの認証の上に実装できる。認証設計が成立しなければ、CLI を作る前に見直せる。
- main にマージした内容がそのまま公開される。そのため、`check` が通らないと main を更新できないルールセットを、例外なしで設定した（2026-12-07）。
- 認証PoCで、次のことも確かめる。
  - Access で保護した URL への `void deploy` が GitHub Actions から動くこと
  - 動作確認用の Service Token では、記事の API が拒否されること
