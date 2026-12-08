# 調査：外部サービスの無料枠と、超過時に課金されるかどうか

- 調査日：2026-12-06
- 目的：利用者1人で使う CMS を、費用が発生しない構成にするための事実を集める（[未決定事項](../open-questions.md) V-02、[ADR-037](../decisions/037-platform-and-scope.md)）。判断は [ADR-056](../decisions/056-zero-cost-configuration.md) に記録した。
- 対象：Cloudflare Zero Trust（Access）、Workers、Workers Builds、Workers KV、Durable Objects、R2、WAF のレート制限、GitHub Actions。
- 根拠の種類：公式ドキュメント、Cloudflare 社員の回答、コミュニティ MVP の回答、利用者の報告を区別して書く。
- アカウントの実際の契約状態（支払い方法の有無、Workers のプラン、GitHub の予算設定）は、ダッシュボードにログインしていないため確かめていない。

## まとめ

| サービス | 無料枠を超えたとき | 根拠 |
| --- | --- | --- |
| Zero Trust Free（Access） | 50席を超えるログインはブロック。課金されない。課金は席単位だけで、通信量では課金されない | 公式、社員（2023）、MVP（2026） |
| Workers Free | 1日10万リクエストを超えると Error 1027、CPU 10ms を超えると Error 1102。課金の記述はない | 公式 |
| Workers Builds（Free） | 月3,000分を使い切ると「Builds paused」で止まる。Free に超過料金はない | 公式（枠）、利用者の報告（停止の挙動） |
| Workers KV（Free） | 日次上限を超えた種類の操作はエラーで失敗する | 公式 |
| Durable Objects（Free、SQLite 版） | 日次上限を超えた種類の操作はエラーで失敗する | 公式 |
| R2 | 超過分は課金される。止める上限は存在しない | 公式 |
| WAF レート制限（Free） | 1ルール。2022年から使用量で課金されない | 公式ブログ、公式ドキュメント |
| GitHub Actions（private リポジトリ） | 支払い方法がなければ止まる。あれば課金され、予算で「Stop usage」を選んだ場合だけ止まる | 公式 |

R2 だけが、Cloudflare 側で課金を止める手段を持たない。

## Cloudflare Zero Trust Free

- 50ユーザーまで無料（[料金ページ](https://www.cloudflare.com/plans/sase-zero-trust.md)）。
- 始めるときに支払い方法の入力を求められる。「Free プランでもこの手順は必要だが、課金はされない」（[Cloudflare One setup](https://developers.cloudflare.com/cloudflare-one/setup/)）。
- 席の数え方（[Seat management](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/seat-management/)）
  - Access の認証（アプリや App Launcher へのログイン）で1席を消費する。同じユーザーは、アプリやログインの回数にかかわらず1席。
  - サービストークンは席を消費しない。
  - 席を使い切ると、それ以上のユーザーのログインはブロックされる。
  - 使われていない席を自動で外す設定がある（既定は無効。1か月〜1年で指定）。
- 超過の扱い
  - Cloudflare 社員（当時）の回答（2023年3月、解決済み）：「Free で50ユーザーに達すると、席を空けるまで追加できない。Zero Trust Free に自動課金や超過料金はない」（[スレッド](https://community.cloudflare.com/t/what-happens-if-i-exceed-50-users/479340)）。
  - MVP の回答（2026年10月）：1人のユーザーとサービストークン数個で Access を使う構成について「Zero Trust については追加料金なし」。申し込み画面の超過課金への同意欄は有料プランと同じ申し込みフォームのもの。Zero Trust は有料プランでも席単位でしか課金されない。料金が発生するのは、有料プランや有料の追加機能（例：Log Explorer）を改めて申し込んだときだけ。50席を超えたら「ブロック」。0円の上限を強制する設定は「ない」（[スレッド](https://community.cloudflare.com/t/zero-trust-free-access-billing-risks-and-a-strict-0-spending-limit/969909)、[別スレッド](https://community.cloudflare.com/t/zero-trust-free-hard-0-cap-or-blocked-at-50-seats/976840)）。
- ログの保持は最大24時間（料金ページ）。サービストークンはアカウント全体で50個、Access アプリは500個まで（[Account limits](https://developers.cloudflare.com/cloudflare-one/account-limits/)）。

## Workers、Workers Builds、Workers KV

- Workers Free：「Workers Free のアカウントは1日10万リクエストまで」とアカウント単位で定めている（UTC の0時にリセット）。超えると Error 1027。ルートの設定が fail open なら Worker を迂回して元のサーバーへ流れ、fail closed なら 1027 のエラーページを返す（同ページ）。CPU は1リクエスト10ms で、超えると Error 1102（[Limits](https://developers.cloudflare.com/workers/platform/limits/)）。課金の記述は Workers Paid（月額最低5ドル）にだけある（[Pricing](https://developers.cloudflare.com/workers/platform/pricing/)）。
- 静的アセットへのリクエストは無料・無制限（Pricing）。
- 支出の上限（Spending limit）で止められるのは Workers と Durable Objects だけで、R2 や KV は対象外（[Spend management](https://developers.cloudflare.com/billing/manage/spend-management/)）。
- Workers Builds（Free）：月3,000分、同時1件、タイムアウト20分（[Limits and pricing](https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/)）。使い切ったときの挙動は公式ページにない。利用者の報告では「Builds paused」と表示され、翌月のリセットまで止まる（[コミュニティ](https://community.cloudflare.com/t/worker-build-minutes-didnt-reset-at-end-of-month/916229)）。超過料金は有料プランにだけある。
- Workers KV（Free）：読み取り10万/日、書き込み・削除・一覧は各1,000/日、保存1GB。「上限を超えると、その種類の操作はエラーで失敗する」（[KV pricing](https://developers.cloudflare.com/kv/platform/pricing/)）。既存サイト（`suzuuuuu09.com`）は KV を使っている。

## Durable Objects（Free）

- Workers Free でも使える。使えるのは SQLite 版だけ（[Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)、[Limits](https://developers.cloudflare.com/durable-objects/platform/limits/)）。
- 無料の範囲（1日）：リクエスト10万、実行時間 13,000 GB-s、行の読み取り500万、行の書き込み10万。保存はアカウント全体で 5 GB。UTC の0時にリセット。「無料枠のどれかを超えると、その種類の操作はエラーで失敗する」（Pricing）。
- 1つのオブジェクトは単一スレッドで、協調的にマルチタスクする（[What are Durable Objects](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/)）。`await` の箇所でほかのリクエストが割り込み得るので、判定と記録は `await` を挟まずに行う必要がある。
- 保存領域はリクエストをまたいで永続する。メモリ上の状態は、しばらく使われないと消える（同ページ）。

## R2

- 無料枠（Standard ストレージのみ）：保存 10 GB-month、Class A 100万/月、Class B 1,000万/月、外部への転送は無料（[R2 pricing](https://developers.cloudflare.com/r2/pricing/)）。
- Standard の単価：保存 0.015ドル/GB-month、Class A 4.50ドル/100万回、Class B 0.36ドル/100万回（同ページ）。Worker の R2 バインディングでの `get` が Class B として数えられるかは、同ページに明記がない（Workers 経由でも転送料がかからないことだけが書かれている）。Workers のプランに関係なく、アカウント全体で共有する。
- Infrequent Access には無料枠がない。最低保存期間30日、取り出し料金がかかる（同ページ）。
- 超過分は課金される。予算アラートは「通知だけで、利用を止めない」（[Budget alerts](https://developers.cloudflare.com/billing/manage/budget-alerts/)）。予算アラートは当月の従量課金の累計がしきい値を超えるとメールを1通送る。使えるのは Pay-as-you-go のアカウントだけで、しきい値の下限と、超えてから通知までの時間は同ページに記載がない。支出の上限も R2 を対象にしていない。
- 操作の区分（R2 pricing）
  - Class A：`ListObjects`、`PutObject`、`CopyObject`、マルチパート関連など
  - Class B：`GetObject`、`HeadObject` など
  - 無料：`DeleteObject`、`DeleteBucket`、`AbortMultipartUpload`
  - 認証・認可で失敗したリクエストは課金されない。条件付きヘッダーで 412 になった `PutObject` は Class A として課金される。
- 公開バケットをカスタムドメインで配信すると、Cloudflare のキャッシュを通る。キャッシュに当たったリクエストは R2 に届かない（[Public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/)、[Cache と R2](https://developers.cloudflare.com/cache/interaction-cloudflare-products/r2/)）。`r2.dev` はキャッシュも WAF も使えない。
- バケットには「マルチパートアップロードを開始から7日で期限切れにする」既定のライフサイクルルールがある。ライフサイクルルールで Infrequent Access へ移すこともでき、バケットの既定のストレージクラスも変えられる（[Object lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)、[Storage classes](https://developers.cloudflare.com/r2/buckets/storage-classes/)）。途中で止まったマルチパートアップロードが保存量に数えられるかは料金ページに明記がないが、公式の例は「保存量に数えられないよう、失敗時に中止する」としている（[Upload objects](https://developers.cloudflare.com/r2/objects/multipart-objects/)）。
- 使用量は GraphQL Analytics API の `r2StorageAdaptiveGroups`・`r2OperationsAdaptiveGroups` でアカウント単位に取れる（[Metrics and analytics](https://developers.cloudflare.com/r2/platform/metrics-analytics/)）。ただし「課金の基準として使うべきではない」とされており、請求額と完全には一致しない。API の利用には回数制限（5分間に300クエリなど）があるが、課金の記述はない（[GraphQL API limits](https://developers.cloudflare.com/analytics/graphql-api/limits/)）。
- 2026-12-08 に、CMS を置いている実際のアカウントで GraphQL Analytics API から取得できることを確かめた（公式ドキュメントには、Free のアカウントで使えるかの記載がない。アカウントの Workers のプランは、このときの権限では確かめていない）。
  - `cf` CLI の OAuth ログインで、`account:read`（アカウント ID の取得用）と `account-analytics.read` だけを付けて取得できた。R2 の権限は要らなかった。API トークンの「Account Analytics: Read」では試していない。
  - どちらのデータセットも `enabled: true`、1回の問い合わせは最大32日（`maxDuration: 2764800`）、さかのぼれるのは90日（`notOlderThan: 7776000`）。公式ドキュメントは、問い合わせの範囲を最大31日としている。
  - `r2StorageAdaptiveGroups` の `max` は、`bucketName` で分けないとバケットの合計にならず、項目ごとに最大のバケットの値が返る。**アカウント全体の保存量は、`bucketName` で分けて取得し、足し合わせる。**
  - 保存量の最新の値は、バケットによって約40分前と約60分前のものだった。操作数の遅れは測っていない。
  - 直近31日の使用量は、2つのバケットの合計で約40 MB、Class A が26回、Class B が約1.6万回（うち約1.2万回は `userError`）。

## WAF のレート制限

- Free プランは1ルール、IP 単位、期間10秒、遮断10秒、式に使えるのはパスなど（[Rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)）。
- 2022年9月から、Free・Pro・Business のレート制限は使用量で課金されない。使用量で課金されるのは旧バージョンだけ（[公式ブログ](https://blog.cloudflare.com/unmetered-ratelimiting/)）。

## GitHub Actions

- GitHub Free は private リポジトリで月12ドル相当の実行時間（Linux 2コアで約2,000分）と、アーティファクト保存 500 MB を含む。public リポジトリの標準ランナーは無料（[Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)）。
- 支払い方法が登録されていなければ、含まれる分を使い切った時点で止まる。登録されていれば超過分を課金し、予算で止められる（同ページ）。
- 予算で「Stop usage when budget limit is reached」を選んだ場合だけ利用が止まる。選ばなければ通知だけ（[Preventing overspending](https://docs.github.com/en/billing/managing-your-billing/preventing-overspending)）。個人アカウントの既定の予算は、公式ドキュメントに記載がない。
- 公開のたびに `portfolio-content`（private）の `rebuild-portfolio.yml` が動く。Workers Builds のデプロイフックを呼ぶだけで、タイムアウトは2分。毎回タイムアウトまで動いたとしても、含まれる約2,000分で月1,000回の公開まで収まる。ただし含まれる時間はアカウントのすべての private リポジトリで共有するので、ほかの private リポジトリの Actions の利用分はここから差し引かれる（`portfolio-content` のワークフローはこの1つだけ）。
