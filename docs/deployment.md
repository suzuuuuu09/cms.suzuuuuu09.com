# 公開とデプロイの手順

[ADR-062](decisions/062-early-access-and-deploy.md) の公開を行うときの手順。**Access を設定する前にデプロイしない。** 手順1〜5は2026-12-08に実施した（Access のアプリケーションと本番の値は、画面の代わりに `cf` CLI で設定した）。手順6の前に、下の「ドメイン設定を引き継ぐ状態に戻す」も行った。

トークンや鍵を、チャット・Issue・リポジトリに貼らない。

## 1. Zero Trust Free に申し込む（約10分）

1. Cloudflare アカウントの2段階認証を有効にする。
2. [ダッシュボード](https://dash.cloudflare.com/)で Zero Trust を開き、チーム名を決めて Free プランを選ぶ。**請求額が0ドルでなければ中止する。**
3. Integrations > Identity providers で、Cloudflare の「Restrict to account members」が有効なことを確かめる。
4. Access controls > Access settings で、全体のセッションの有効期間（global session duration）を1か月にする。
5. Settings > Admin controls の「Remove inactive users from seats」を1か月にする。

## 2. Access で保護する（約15分）

1. Access controls > Service credentials > Service Tokens で、動作確認用の Service Token を作る。Client Secret は一度しか表示されないので、リポジトリの外に保存する。
2. Access controls > Applications で、Self-hosted のアプリケーションを2つ作る。

   | 項目 | Web 用 | CLI 用 |
   | --- | --- | --- |
   | ホスト名（パスは空） | `cms.suzuuuuu09.com` | `cms-cli.suzuuuuu09.com` |
   | Session Duration | 1週間 | 24時間 |
   | ログイン方法 | Cloudflare だけ | Cloudflare だけ |
   | Allow ポリシー | Cloudflare アカウントの自分のメールアドレスだけ | 同左 |
   | Service Auth ポリシー | 1. の Service Token だけ | 作らない |

3. それぞれの Application Audience（AUD）Tag を控える。
4. App Launcher を有効にし、自分のメールアドレスだけを許可する。認証アプリの登録画面を開くのに要る。
5. Access controls > Access settings の「Allow multi-factor authentication (MFA)」で Authenticator application だけを選び、Authentication duration を「Require every login」にする。「Apply global MFA settings by default」は有効にしない。
6. `https://<チーム名>.cloudflareaccess.com/AddMfaDevice` で、スマートフォンの認証アプリを登録する。最初の1台は追加の確認なしで登録できるため、すぐに行う。
7. Web 用の Allow ポリシーを CLI 用と分け、「Custom MFA settings」で手順5と同じ設定にする。

## 3. 初回のデプロイ（約15分）

main の最新のコミットで、利用者の端末から行う。`cms` と `cms-cli` の DNS レコードが既にある場合は、先に内容を確かめる。

```bash
bash # 入力した値を、このシェルの中だけに置く
pnpm install --frozen-lockfile
cd apps/cms

read -rsp "Service Token の Client ID: " CF_ACCESS_CLIENT_ID; echo
read -rsp "Service Token の Client Secret: " CF_ACCESS_CLIENT_SECRET; echo
export CF_ACCESS_CLIENT_ID CF_ACCESS_CLIENT_SECRET
export CF_ACCESS_READINESS_ORIGIN=https://cms.suzuuuuu09.com
read -rp "Cloudflare のアカウント ID: " CLOUDFLARE_ACCOUNT_ID
export CLOUDFLARE_ACCOUNT_ID

pnpm exec void deploy --platform cloudflare
git diff void.lock.json
```

デプロイすると、`void.lock.json` にアカウント ID が書き込まれる。公開リポジトリに載せないため、差分がそれだけなら `git restore void.lock.json` で戻す。ほかの差分（リソースの ID など）はコミットする。

DNS や証明書の反映待ちで失敗したときは、数分おいて `pnpm exec void deploy --platform cloudflare` をやり直す。

すぐに、どちらのホストも Access のログイン画面（`cloudflareaccess.com`）へ転送されることを確かめる。

```bash
curl -sI https://cms.suzuuuuu09.com/ | grep -iE '^(HTTP|location)'
curl -sI https://cms-cli.suzuuuuu09.com/ | grep -iE '^(HTTP|location)'
```

転送されなければ、Cloudflare の Workers & Pages > `cms-web` でカスタムドメインを外し、手順2を見直す。

## 4. 本番の値を設定する（約10分）

Cloudflare の Workers & Pages > `cms-web` > Settings > Variables and Secrets で、次の11個を**すべて Secret として追加し、1回でまとめてデプロイする**。認証の値・ホスト変数・GitHub の値がそろうまで、API は500を返して記事操作や認証済み API を止める（本番ビルドではモックやホスト検査なしに切り替わらない。[ADR-107](decisions/107-fail-closed-production-config.md)）。

| 名前 | 値 |
| --- | --- |
| `GITHUB_APP_ID` | テスト用リポジトリに入れた GitHub App の ID |
| `GITHUB_APP_PRIVATE_KEY` | PKCS#8 に変換した鍵の全文（変換方法は [README](../README.md)） |
| `GITHUB_CONTENT_OWNER` | テスト用リポジトリの所有者 |
| `GITHUB_CONTENT_REPO` | テスト用リポジトリの名前。**`portfolio-content` にしない** |
| `WEB_ORIGIN` | `https://cms.suzuuuuu09.com` |
| `WEB_ALLOWED_HOST` | `cms.suzuuuuu09.com` |
| `CLI_ALLOWED_HOST` | `cms-cli.suzuuuuu09.com` |
| `WEB_ACCESS_AUD` | Web 用の AUD Tag |
| `CLI_ACCESS_AUD` | CLI 用の AUD Tag |
| `ALLOWED_EMAIL` | Cloudflare アカウントの自分のメールアドレス |
| `CF_ACCESS_TEAM_DOMAIN` | `<チーム名>.cloudflareaccess.com` |

`void secret put` は使えない。値の名前を `env.ts` に宣言する必要があり、このリポジトリには `env.ts` がないため。

## 5. 認証を確かめる（約10分）

1. PC とスマートフォンで `https://cms.suzuuuuu09.com/edit` を開き、テスト用リポジトリの記事が表示されることを確かめる。
2. Service Token では記事の API が `403`（`FORBIDDEN`）になることを確かめる。CI の `deploy` ジョブは、デプロイの直後にこの確認を行う（ステップ名は `Service Token is refused by the articles API (ADR-062)`）。手元で確かめる場合は、手順3のシェルで次のコマンドを実行する。

   ```bash
   curl -s -w '\n%{http_code}\n' \
     -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
     -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
     https://cms.suzuuuuu09.com/api/articles
   ```

3. `cloudflared` の認証で API を呼び、`"actor":"cli"` が返ることを確かめる。

   ```bash
   cloudflared access login https://cms-cli.suzuuuuu09.com
   curl -s -H "cf-access-token: $(cloudflared access token --app=https://cms-cli.suzuuuuu09.com)" \
     https://cms-cli.suzuuuuu09.com/api/session
   ```

終わったら `exit` でシェルを閉じる。

## 6. 自動デプロイを有効にする（約10分）

1. Cloudflare で API トークンを作る。基本権限は `Workers` の Editor（対象は `cms-web` に絞る）とし、Workers Routes の権限は付けない。`r2_buckets` を設定している場合は、Void 1.12.2 がデプロイ前にバケット存在確認（`GET /accounts/<id>/r2/buckets/<name>`）を行うため、追加で `Account > Workers R2 Storage: Read`（読み取りのみ）を許可する（[ADR-062](decisions/062-early-access-and-deploy.md) の追記）。
2. GitHub の Settings > Environments で `production` を作り、Deployment branches を `main` だけにする。
3. `production` の Environment secrets に `CLOUDFLARE_API_TOKEN`・`CLOUDFLARE_ACCOUNT_ID`・`CF_ACCESS_CLIENT_ID`・`CF_ACCESS_CLIENT_SECRET` を登録する。
4. Settings > Secrets and variables > Actions > Variables で、リポジトリの変数 `DEPLOY_ENABLED` を `true` にする。
5. Actions で main の最新の CI を「Re-run all jobs」で再実行し、`deploy` が成功することを確かめる。

## 非公開 R2 バケット `cms-draft-assets` を準備する

画像アップロード API（[ADR-068](decisions/068-r2-image-upload.md)）が使う非公開バケットの準備手順。バインディング `DRAFT_ASSETS`（バケット名 `cms-draft-assets`）は `void.config.ts` の `r2_buckets` に追加済みである。2026-12-09 に実バケットの作成・Secret の設定・CI デプロイ・実ブラウザからの画像アップロードと `GET /api/assets` による表示まで確認済みである。

**手順1〜3は、この設定を含む変更を `main` へマージする（自動デプロイが走る）前に完了させる。** `void.config.ts` は具体的な `bucket_name`（`cms-draft-assets`）を固定しており、自動デプロイではバケットは自動作成されない。バケットがまだ無いままマージすると、自動デプロイが失敗する。手順1〜3を終えられない場合はマージせず、やむを得ずマージする場合は先にリポジトリ変数 `DEPLOY_ENABLED` を `false` にして自動デプロイを止め、手順1〜3の完了後に `true` へ戻す。

1. Cloudflare ダッシュボードの R2 でバケット `cms-draft-assets` を作る。ストレージクラスは Standard にする。**公開設定（r2.dev とカスタムドメイン配信）は有効にしない。**
2. API トークンを作る。権限は「アカウント分析：読み取り」（Account Analytics: Read）だけを付け、他の権限は付けない。トークンの値はリポジトリ・チャット・Issue に貼らない。
3. Workers & Pages > `cms-web` > Settings > Variables and Secrets で、次の2つを Secret として追加し、1回のデプロイでまとめて反映する。

   | 名前 | 値 |
   | --- | --- |
   | `R2_USAGE_ACCOUNT_ID` | Cloudflare アカウント ID |
   | `R2_USAGE_API_TOKEN` | 手順2で作ったトークン |

   Secret の追加・更新後は `"preserve":true` が外れるため、「ドメイン設定を引き継ぐ状態に戻す」を行ってから自動デプロイを走らせる。

4. バケットと Secret の準備ができたら、バインディング付きでデプロイし、アップロード API への疎通を確認する。

## 書き込み調整役を初めてデプロイする

2026-12-09に方法 A（GitHub Actions の `Atomic Deploy`）で初回デプロイを実施した。R2 の書き込み調整役（[ADR-067](decisions/067-r2-write-reservations.md)）は Durable Object のクラスを追加するので、Void のドキュメントによると、最初の1回は通常のデプロイではできない。**実行すると、それより前の版には戻せない。** 1 回目は同時に走っていた通常 CI の deploy と重なり `another Cloudflare operation superseded this deployment` で失敗し、Void が元の版のトリガーに戻した。同じ run を再実行して成功した。`Check non-secret void.lock.json changes` は `no non-account_id structural changes`（warning なし）であった。CI 用 `CLOUDFLARE_API_TOKEN` で Durable Object のクラス追加が通ることを確認できた。その後 `DEPLOY_ENABLED` を `true` に戻し、main の CI を再実行して check・deploy とも成功した。今後 Durable Object のクラスを追加・移行するときは、利用者の承認を得て、次のどちらか（推奨は A）の手順で実施する。

- **方法 A（GitHub Actions から手動実行）：**
  1. GitHub リポジトリの変数 `DEPLOY_ENABLED` を `false` にする（`true` のままでは、通常の CI 自動デプロイが `--atomic` なしで失敗し続ける）。通常の CI deploy と同時に走ると superseded で失敗するため、`DEPLOY_ENABLED=false` にした後、実行中の CI deploy が終わってから Atomic Deploy を実行する。
  2. GitHub リポジトリの Actions > `Atomic Deploy`（[`.github/workflows/atomic-deploy.yml`](../.github/workflows/atomic-deploy.yml)）で `Use workflow from: Branch: main` を選び、`confirm_atomic` にチェックを入れて 1 回だけ実行する（`production` 環境の既存 Secrets を使用。CI 用 `CLOUDFLARE_API_TOKEN` で Durable Object クラス追加が通ることは確認済み）。
  3. 実行後に `Check non-secret void.lock.json changes` ステップの結果を確認する。`::warning::` が出た場合は手元で `account_id` 以外の差分を確認・コミットする（デプロイ後は `void.lock.json` の `migrations` を消したり並べ替えたりしない）。
  4. 動作確認後に `DEPLOY_ENABLED` を `true` へ戻し、GitHub Actions で `main` の最新 CI を「Re-run all jobs」で再実行して通常の自動デプロイが通ることを確かめる。
- **方法 B（端末から実行）：**
  1. GitHub リポジトリの変数 `DEPLOY_ENABLED` を `false` にする（`true` のままでは、通常の CI 自動デプロイが `--atomic` なしでクラス追加を拒否して失敗し続ける）。
  2. 端末で最新の `main` を取得し、手順 3 と同じシェル（`apps/cms` で `CLOUDFLARE_ACCOUNT_ID`・`CF_ACCESS_CLIENT_ID`・`CF_ACCESS_CLIENT_SECRET`・`CF_ACCESS_READINESS_ORIGIN` を設定）で 1 回だけ `pnpm exec void deploy --platform cloudflare --atomic` を実行する（動作確認前に新しい版へ切り替わる）。
  3. デプロイ直後に `git diff void.lock.json` を確かめる。アカウント ID は公開リポジトリに載せないため、差分がアカウント ID だけなら `git restore void.lock.json` で戻し、ほかの差分（`migrations` など）も含まれる場合はアカウント ID を除いたうえでその差分だけをコミットする。デプロイした後は、`void.lock.json` の `migrations` を消したり並べ替えたりしない。
  4. 動作確認後に `DEPLOY_ENABLED` を `true` へ戻し、GitHub Actions で `main` の最新 CI を「Re-run all jobs」で再実行して通常の自動デプロイが通ることを確かめる。

- R2 の書き込み調整役に必要な `R2_USAGE_ACCOUNT_ID` と `R2_USAGE_API_TOKEN`（Account Analytics: Read のみ）の設定手順は「非公開 R2 バケット `cms-draft-assets` を準備する」を参照する。2026-12-09 に、`Account Analytics: Read` のみの API トークンで実アカウントの R2 使用量を取得できることを確認済みである。ないと、書き込みをすべて拒否する。

## Phase 6：本番接続

記事の保存先を、テスト用リポジトリから `portfolio-content` に切り替えるまでの手順。**各手順は、その場で利用者の承認を得てから行う。** この節は2026-12-11に用意したもので、同日に手順1を読み取りだけで行った（結果は [ADR-056](decisions/056-zero-cost-configuration.md) の2026-12-11の追記）。Workers Builds が月の上限で止まることは確かめられず、Workers Paid の契約がないことから、未確認のまま進めると利用者が決めた。同日に、手順2のうち Access の外からの `302`・Web 用のポリシーの2段階認証（設定）・`cloudflared` での `"actor":"cli"` と、手順3（clone して最新の main を確認）、手順6-1（ルールセット `cms-main-protection`）、手順6-2のうち GitHub App への Actions: Read の追加と承認を行った。手順4も同日に行い、公開バケットのカスタムドメインを外してから Worker をデプロイするまで約6秒で、`assets/` の231件が Worker 経由で `200` と `Cache-Control: public, max-age=31536000, immutable` を返し、公開バケットのカスタムドメインは0件、`r2.dev` は無効（`401`）であることを確かめた。デプロイには、Workers Scripts・Workers Routes・DNS の書き込みだけを持つ期限3時間のアカウントのトークンを作って使い、終わった後に削除した。同日に、続けて次を行った。手順2の Service Token の確認（`main` のデプロイ後の CI ステップが成功）。手順5（利用者が端末のサイトデータを削除）。手順6-2のインストール先を `portfolio-content` だけに変更（利用者。Actions: Read の追加・承認は先に済み）。手順6-4-1で `DEPLOY_ENABLED` を `false` にし（実行中・待機中の CI はなかった）、6-4-2で PR #83（`PUBLIC_ASSETS`）をマージした。6-4-3で `cf workers secrets bulk-edit` により `GITHUB_CONTENT_OWNER` と `GITHUB_CONTENT_REPO` を1回で変えた。6-4-4の `preserve` は、デプロイの注釈だけを戻した状態では CI の `deploy` が失敗したため、下の「ドメイン設定を引き継ぐ状態に戻す」の手順4の方法で版を作り直して戻した。6-4-5で `DEPLOY_ENABLED` を `true` に戻して main の CI を再実行し、`deploy` と Service Token の確認が成功した。手順6-5の参考として、CLI 用のホストの記事一覧（`GET /api/articles`）が `portfolio-content` の32件を返すことを書き込みなしで確かめた。これは Web 画面の確認の代わりではなく、6-5 の記事一覧と公開の確認ダイアログは未実施、Web での作成・保存はしていないので下書きブランチの確認は対象外である。残りは、手順2の Web 用ログインで2段階認証のコードを求められることの確認、手順6-5の Web 画面での確認、手順6-6である。

### 着手前に確かめたこと（2026-12-11、読み取りのみ）

- Access の外からは、`https://cms.suzuuuuu09.com/`・`/api/articles` と `https://cms-cli.suzuuuuu09.com/api/articles` のどれも、Access のログイン画面へ `302` でリダイレクトされる。`workers.dev` は `404` だった。
- `portfolio-content` は非公開で、着手前の時点では main にブランチ保護もルールセットもなかった（手順6-1で追加済み）。main への push で Workers Builds を呼ぶ workflow（`rebuild-portfolio.yml`）がある。
- `portfolio-content` の記事32件（blog・product・固定ページ）に、CMS の公開時の検証（[ADR-082](decisions/082-publication-on-github-store.md)）を書き込みなしで当てると、止まる記事は0件、参照の警告は0件だった。記事が参照するアセット213件は、すべて `assets/` にあった。
- `assets/` の231件は、すべて `https://content.suzuuuuu09.com/assets/<ファイル名>` で `200` を返した。公開用の R2 にあるとみなせるため、`PUBLIC_ASSETS` を既存の公開バケットにつないでも、既存の記事の更新は `422 MISSING_ASSETS` にならない見込みである（[ADR-083](decisions/083-publication-assets-and-deploy-status.md)）。配信元がそのバケットであることは、手順1で確かめる。

### 1. 費用0円の構成を確かめる（ダッシュボード、約20分）

[ADR-056](decisions/056-zero-cost-configuration.md) の構成になっているかを、画面で確かめる。設定を変える必要があれば、その場で止めて相談する。

- Cloudflare
  - Workers & Pages の Plans で、アカウントが Workers Free であること。Workers Paid なら、ADR-056 の前提が崩れるので先へ進まない。
  - Workers Builds の利用状況で、月の上限に達したら止まる（追加課金がない）こと。
  - R2 の各バケットの Settings で、既定のストレージクラスが Standard で、Infrequent Access へ移すライフサイクルルールがないこと。マルチパートの中止の既定のルール（7日）は残す。
  - R2 の Settings にある公開バケットの「カスタムドメイン」と「r2.dev」の状態を書き留める。`content.suzuuuuu09.com` がそのバケットのカスタムドメインであることを確かめる（手順4で無効にする）。
  - R2 の「API トークンの管理」と、アカウントの API トークンの一覧で、[ADR-085](decisions/085-other-project-r2-tokens.md) の基準を満たすこと（CMS のバケットに書き込む目的のトークンがない。別のプロジェクトのトークンは残す）。CMS は R2 にバインディングで書くので、トークンは要らない。CI のトークンは `Workers R2 Storage: Read` だけである（手順6）。
  - Zero Trust の Plan が Free で、Access のポリシーが自分のメールアドレスだけを許可していること。使われていない席を外す設定が1か月で有効なこと。
  - Billing で、Pay-as-you-go なら予算アラートを最も小さい金額で設定する（Pay-as-you-go でなければ設定できない）。
- GitHub
  - Settings > Billing and licensing で、支払い方法が登録されているなら、Actions などの従量課金の予算を0ドルにし、「Stop usage when budget limit is reached」を選ぶ。登録されていなければ、何もしない。
  - 同じ画面の Usage で、当月の Actions の使用分数を確かめる。このリポジトリは公開なので、Actions は Free の分数を消費しない。非公開の `portfolio-content` とテスト用リポジトリは、main への push のたびに Free に含まれる分数を消費する（1回の実行は数秒でも、1分として数えられる）。含まれる分を使い切ると、予算0ドルと Stop usage の設定では Actions が止まり、`rebuild-portfolio.yml` が動かないため、公開してもサイトが作り直されない。そのとき、CMS のデプロイ状態は `pending` のまま10分で止まるか `failure` になる。使用分数が含まれる分に近ければ、本番接続を延ばすか、テスト用リポジトリの `poc-push.yml` を消す。

### 2. 認証とオリジン保護を確かめ直す（約10分）

上の「5. 認証を確かめる」を、もう一度行う。Service Token による `403` の確認については、CI の `deploy` ジョブ（`main` への push で `DEPLOY_ENABLED=true` のとき）と `atomic-deploy.yml` が、`void deploy` の後に Service Token で記事の API が `403`（`FORBIDDEN`）になることを確かめる（`scripts/check-service-token-refused.sh`）。そのステップが成功したデプロイがあれば確認済みとし、なければ（手元でのデプロイや `DEPLOY_ENABLED=false` の間など）上の手順5-2を手元で行う。あわせて、Web 用のログインで2段階認証のコードを求められることを確かめる（[ADR-062](decisions/062-early-access-and-deploy.md) の追記）。

### 3. バックアップを確かめる（約5分）

- `portfolio-content` を手元に `git clone` し、最新の main があることを確かめる。
- 既存のアセットは `portfolio-content` の `assets/` にもある。CMS がこれから公開用の R2 にコピーするアセットは、非公開バケット `cms-draft-assets` にも残る。
- 戻せる範囲と戻し方は次のとおり。
  - CMS の公開・非公開化・削除は、それぞれ main に1コミットを足す（[ADR-082](decisions/082-publication-on-github-store.md)）。手順6-1のルールセットで強制更新はできないので、戻すときは、その記事を CMS で非公開化するか、手元で `git revert` したコミットを通常の push で main に入れる。どちらも `rebuild-portfolio.yml` でサイトが作り直される。削除した記事は、CMS の「破棄・削除済み」から復元できる。
  - CMS が公開用の R2 にコピーしたアセットは、公開を戻しても消えない（ADR-040）。不要なら、R2 の画面で手作業で消す。
  - 手順4の配信の切り替えは、Git では戻らない。戻すときは、Worker から `content.suzuuuuu09.com` を外し、公開バケットのカスタムドメインを有効に戻す。

### 4. 公開アセットの配信を Worker に切り替える（承認が必要）

[ADR-084](decisions/084-public-asset-worker.md) の2026-12-11の追記の順に行う（「切り替え」の節の元の順序では、カスタムドメインを付けられない）。既存サイトの画像の配信が変わる。`content.suzuuuuu09.com` は公開バケットのカスタムドメインなので、外してから Worker のカスタムドメインに付ける。その間（数十秒〜数分）は既存サイトの画像が表示されない。

1. Wrangler にログインし（`pnpm --filter @cms/public-assets exec wrangler login`）、`pnpm --filter @cms/public-assets exec wrangler deploy --dry-run` が通ることを確かめる。
2. 公開バケットのカスタムドメイン `content.suzuuuuu09.com` を外す（R2 の画面の Settings > Custom Domains、または Cloudflare の API）。
3. すぐに `pnpm --filter @cms/public-assets run deploy` を実行する。Worker のデプロイと、カスタムドメイン `content.suzuuuuu09.com` の割り当てが行われる。
4. 戻すときは、Worker からカスタムドメインを外し、公開バケットのカスタムドメインに `content.suzuuuuu09.com` を付け直す。

切り替えた後、次のすべてを確かめる。

- `assets/` の231件が、同じ URL で `200` を返す。応答の `Cache-Control` が `public, max-age=31536000, immutable` であることで、Worker から返ったと分かる。
- 公開バケットの Settings で、カスタムドメインと `r2.dev` がどちらも無効になっている。手順1で書き留めた `r2.dev` の URL に `curl -I` を送り、`200` が返らない。
- Worker はカスタムドメインで割り当てるので、Worker を通らずに元のサーバーへ流れる経路はない。ルートの fail closed の確認（[ADR-056](decisions/056-zero-cost-configuration.md)）は要らない。

### 5. 各端末で CMS のサイトデータを消す（約5分）

テスト中の **未同期の変更** は、同じオリジンの IndexedDB に残る。本番の同じ記事IDの記事に混ざらないよう、手順6の前に、CMS を開いたことのある端末ですべて消す（[ADR-062](decisions/062-early-access-and-deploy.md)）。

- PC：ブラウザの開発者ツールの Application > Storage で、`https://cms.suzuuuuu09.com` の「Clear site data」を押す。
- スマートフォン：ブラウザの設定のサイトデータから、`cms.suzuuuuu09.com` のデータを削除する。

### 6. 本番に接続する（承認が必要）

1. `portfolio-content` の main に、ルールセット（Block force pushes と Restrict deletions、バイパスなし）を設定する。テスト用リポジトリと同じ設定で、Claude が `gh` で設定する（2026-12-11 に利用者が設定すると決めた）。
2. CMS の GitHub App の設定で、次の2つを行う。
   - 権限に「Actions: Read」を足す（[ADR-083](decisions/083-publication-assets-and-deploy-status.md)）。
   - インストール先のリポジトリを、テスト用リポジトリから `portfolio-content` だけに変え、権限の変更を承認する。
3. `void.config.ts` の `r2_buckets` に、`PUBLIC_ASSETS`（既存の公開バケット）を足す PR を作る。この時点ではマージしない。
4. 次の順に、1つずつ行う。途中で自動デプロイが走らないよう、最初に止めて、最後に戻す。
   1. `DEPLOY_ENABLED` を `false` にする。実行中の CI の `deploy` があれば、終わるまで待つ。
   2. 手順6-3の PR をマージする。`DEPLOY_ENABLED` が `false` なので、自動デプロイは走らない。
   3. `cms-web` の Secret の `GITHUB_CONTENT_OWNER` と `GITHUB_CONTENT_REPO` を `portfolio-content` に変え、1回でまとめてデプロイする。この時点で稼働するのは、`PUBLIC_ASSETS` のない前の版のコードに新しい Secret を足したものである。
   4. Secret を変えると `"preserve":true` が外れるので、下の「ドメイン設定を引き継ぐ状態に戻す」を行う。その手順2で、手順6-4-2でマージした最新の main をデプロイするので、`PUBLIC_ASSETS` もここで有効になる。
   5. `DEPLOY_ENABLED` を `true` に戻し、main の最新の CI を「Re-run all jobs」で再実行して、`deploy` が成功することを確かめる。
5. 接続を確かめる。**公開・非公開化・削除は押さない。**
   - 記事一覧に、`portfolio-content` の記事が並ぶこと。
   - 既存の記事を1件開き、公開の確認ダイアログを開いて、違反と見つからない画像が0件であることを確かめたら、公開せずに閉じる。ダイアログは、端末に未同期の変更があるときだけ先に保存する。開いた直後の記事には未同期の変更がないので、何も書き込まない。公開前の確認（`GET /api/articles/publication-check`）も書き込まない。
   - 全32件と参照するアセット213件は、2026-12-11 に書き込みなしの検証で確かめた（上の「着手前に確かめたこと」）。接続後の確認は、本番の値で API が動くことを確かめる抜き取りであり、全件を保証するものではない。
   - 記事を作成した場合は一覧に「下書き」、公開済みの記事を保存した場合は「編集中」と出ることを確かめ、不要なら「下書きを破棄」する。2027-01-02 から下書きはD1に保存するので、`portfolio-content` に下書きブランチはできない（[ADR-124](decisions/124-drafts-in-d1.md)）。
6. 実際の R2 へのコピー（[ADR-083](decisions/083-publication-assets-and-deploy-status.md)）は、接続の確認では行わない。新しい画像を含む記事を初めて公開したときに、次を確かめる。
   - 公開が成功し、その画像が `https://content.suzuuuuu09.com/assets/<キー>` で `200` を返す。
   - デプロイ状態が `success` になり、サイトの記事に画像が表示される。
   - 失敗した場合は、エラーの内容を記録し、記事を非公開化するか、画像を外して公開し直す。

## 使われなくなった公開コピーの掃除

`cms-web` は毎日 19:00 UTC（日本時間 4:00）に、CMS が追跡している公開コピーのうち、使われなくなったものを消す（[ADR-108](decisions/108-sweep-unused-public-copies.md)）。Durable Object のアラームで動く（[ADR-110](decisions/110-sweep-by-durable-object-alarm.md)）。

初回のデプロイでは、次を確かめる。

1. CMS で画像の一覧を一度開く。最初のアラームは、Durable Object が使われたときに入る。
2. 翌日以降、`cms-web` のログか Durable Object のメトリクスで、19:00 UTC のアラームの実行が成功し、CPU 時間の上限で止まっていないこと。

消したキー、消さずに残した理由、掃除の失敗は、`cms-web` のログに `public-copy-sweep` で始まる行として出る。失敗が続いても CMS の画面には出ない。

`cms-web` に Cron Trigger・Queue の受信・Workflow を足さない。足すと、次の自動デプロイから失敗する。

配信用 Worker のキャッシュの期限を変えるには、`pnpm --filter @cms/public-assets run deploy` を手元で実行する。既存サイトの画像も配信しているので、利用者の承認を得てから行う。それより前に入ったキャッシュは最長1年残るので、必要なら Cloudflare の画面で Purge Everything を一度だけ行う。

急いで画像を取り下げるときは、ほかの公開中の記事が使っていないことを確かめ、`portfolio-content` バケットから消して、Purge Everything を行う。

## D1のバックアップ

`cms-web` は、公開コピーの掃除の10分後（日本時間 4:10 ごろ）に、D1の下書きと履歴を `portfolio-content` の `backup/d1` ブランチへ書き出す（[ADR-125](decisions/125-daily-d1-backup.md)）。**D1の `store_state.mode` が `d1` のときだけ動く。** `github` と `frozen` では、GitHubへ何も送らない。本番の `mode` は 2027-01-02 に `d1` にした。**本番での最初の書き出しは、まだ確かめていない。** 確かめるまでは、手動の書き出しを続ける（[手順](d1-migration.md#7日以内自動バックアップを動かす)）。

- 動いているかは、`backup/d1` の最新のコミットの日時で確かめる。変更がない日も1つコミットする。失敗しても CMS の画面には出ない。
- ログには `d1-backup` で始まる行が出る。`pending` が0でなければ、1回に送れる量を超えた分か、一覧を読んだ後に取り消されて入らなかった分がある。超えた分は次の日に続きを送る。
- `backup/d1` を手で変えない。`manifest.json` が読めなくなると、上書きせずに失敗し続ける。そのときは `backup/d1` を別の名前に変えると、次の回に最初から書き出す。

### バックアップから戻す

1. バックアップを、このリポジトリの外に取り出す。

   ```bash
   git clone --depth 1 --branch backup/d1 https://github.com/suzuuuuu09/portfolio-content.git <リポジトリ外の保存先>
   ```

2. 新しいD1データベースを作り、`apps/cms/sql/d1-schema.sql` を適用する（[移行手順の段階2](d1-migration.md#段階2空のd1を本番につなぐ)の手順3・4と同じ。名前は変える）。
3. リポジトリの直下で復元する。終わりに、戻した全件をバックアップと比べる。

   ```bash
   node apps/cms/scripts/d1-migration/run.mjs restore-backup \
     --database <空のD1のID> --backup <手順1の保存先>
   ```

`apps/cms/void.config.ts` にある本番のデータベース、復元先の下書き・履歴・`jobs` が1行でもあるとき、`mode` が `d1` のとき、`pending` が0でないときは、何も変えずに断る。`pending` が0でなくても入っている分だけを戻す場合は、`--allow-partial` を付ける。

誤って消した後に書き出しが動いた場合は、手順1で `--depth 1` を付けずに取り出し、消す前の日時のコミットを `git checkout` してから復元する。

途中で止まったら、別の空のデータベースでやり直す。復元しただけでは `mode` は `github` のままである。**本番につなぐ前に `frozen` にする。** `github` のままつなぐと、GitHubに残る古い下書きが見える。つなぐ順番は[移行ツール](d1-migration.md#移行ツール)の「復元」に従い、利用者の承認を得てから行う。

## 困ったとき

- **自動デプロイを止める**：`DEPLOY_ENABLED` を `false` にする。公開中の CMS は止まらない。
- **下書きの保存先をGitHubへ戻す**：D1の `mode` だけを `github` に変えない。GitHubには切り替え前の古い下書きしかない。[GitHubへ戻す手順](d1-migration.md#githubへ戻す手順)に従い、利用者の承認を得る。
- **前の版に戻す**：D1に対応する前の版（2027-01-02 の #186 より前）へは戻さない。GitHubに残る古い下書きを読むためである。#193 より前へ戻した間は自動バックアップが動かないので、手動の `export` を1日1回行う。`apps/cms` で `pnpm exec void project rollback` を実行する。戻した版の `workers/message` に `"preserve":true` がなければ、次の自動デプロイは `10084` で失敗する。そのときは「ドメイン設定を引き継ぐ状態に戻す」を行う。
- **ドメインを変える**：先に Access を設定し、`DEPLOY_ENABLED` を `false` にする。`void.config.ts` の `routes` を変え、`preview_urls: false` を一時的に足して、手順3と同じ方法で端末からデプロイする。その後「ドメイン設定を引き継ぐ状態に戻す」を行う。`routes` だけを変えると、Void はデプロイを拒否する。Access で保護していないホスト名を足さない。
- **ドメイン設定を引き継ぐ状態に戻す**：自動デプロイのトークンはドメイン設定を書き直せないため、稼働中の版に `"preserve":true` の記録が要る（[ADR-062](decisions/062-early-access-and-deploy.md)）。Secret の追加・ローテーション直後にも `"preserve":true` が外れて次回自動デプロイが失敗することがある。`DEPLOY_ENABLED` を `false` にし、手順3のシェルの `apps/cms` で行う。
  1. `void.config.ts` に `preview_urls` がないことを確かめ、`.void/project.json` があれば消す。
  2. 最新の版が稼働中の版でなければ、手順3と同じ方法で一度デプロイする。
  3. `pnpm exec void deploy` を実行し、既存の Worker へのリンクに「Yes」と答える。`last updated via the script API` で止まったら、次へ進む。
  4. `cf workers versions create --prebuilt` を実行し、最後の更新が自分のデプロイだと確かめてから続行する。Void は `preserve` を稼働中の**版**の `workers/message` から読むため、デプロイにだけ注釈をつけても足りない。2026-12-11 は、手順3の `void deploy` の代わりに次を行った（`void deploy` の役割は既存の Worker との対応づけで、`.void/project.json` を使わない CI のデプロイでは不要だった）。(1) Secret を変える前に `cf workers deployments list` で稼働中のデプロイの `workers/message`（`"preserve":true` を含む）を保存する。(2) Secret を変えた後、最新の main で `apps/cms` の `pnpm build` を行う。(3) `cf workers versions create --prebuilt --message "<保存した workers/message>"` を端末で実行し、script API による最後の更新が自分の Secret 変更だと確かめて続ける。Secret は `keep_bindings` で引き継がれる。(4) `cf workers deployments create` で、その版に100%、同じ注釈で切り替え、`cf workers secrets list` で Secret の名前が前と同じことを確かめる。(5) 次の手順5の代わりに、`DEPLOY_ENABLED` を `true` に戻して CI の `deploy` を再実行する。最新の main（`PUBLIC_ASSETS` を含む）は(2)の版で既に稼働している。
  5. `cf workers deployments create` でその版に100%切り替え、`pnpm exec void deploy --platform cloudflare` を実行する。
- **端末をなくした**：Cloudflare のパスワードを変え、Zero Trust の Team & Resources > Users で自分のセッションを無効にする（Revoke）。
- **認証アプリを使えなくなった**：Zero Trust の Team & Resources > Users で自分の MFA devices を消し、手順2の6で登録し直す。
- **Service Token の期限が切れた**：デプロイの動作確認が失敗する。新しい Service Token を作り、Service Auth ポリシーと GitHub の Secrets を差し替える。
