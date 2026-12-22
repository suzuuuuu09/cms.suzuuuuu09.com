# 残課題の再検証（2026-12-22）

- 対象：#128、#129、[未決定事項](../open-questions.md) の V-01〜V-11
- 確認したコード：`origin/main` の `41f97fd` と、そこから作った修正ブランチ
- 本番に対しては読み取りだけを行った。書き込みは、テスト用リポジトリの一時ブランチ（終了後に削除）だけ。
- 2026-12-22 に、利用者が ADR-112〜117 を承認した。表の該当する行は承認後の状態にした。
- 位置づけ：調査時点の記録。最新の残りは [未決定事項](../open-questions.md) を見る。

## 読み方

| 状態 | 意味 |
| --- | --- |
| 解決済み | 実物（本番、実GitHub、実ブラウザ、実データ）か、その項目に十分なテストで確かめた |
| 未解決 | 設計は決まったが、コードがまだない。右に ADR を書く |
| 外部設定の確認待ち | 本番の画面・ダッシュボード・実機でしか確かめられない。右の `C-番号` の手順は後半にある |

パスの省略：`tests/` は `apps/cms/tests/`、`server/` は `apps/cms/src/server/`、`lib/` は `apps/cms/src/lib/`。「実測」は 2026-12-22 に実行した結果。

## #128 公開アセットとキャッシュが残る

| # | 場面 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| 128-1 | 非公開化のあとに R2 に残る | 外部設定の確認待ち C-3 | 掃除のコードはある。`tests/public-copy-sweep.test.ts:120`、`server/r2/write-coordinator.ts:59-73`、ADR-108・110。本番でアラームが動いた証拠はまだない |
| 128-2 | 記事の削除のあとに R2 に残る | 外部設定の確認待ち C-3 | 同上（同じテストが削除も含む） |
| 128-3 | 公開が 409・503 で失敗したあとに残る | 外部設定の確認待ち C-3 | 同上。公開と掃除が重なる全順序は `tests/public-copy-sweep-interleavings.test.ts:242`、実 workerd のアラームは `tests/r2-write-coordinator.test.ts:294-323` |
| 128-4 | 公開済み記事の更新で画像を外したあとに残る | 外部設定の確認待ち C-3 | 同上（`tests/public-copy-sweep.test.ts:120`） |
| 128-5 | 「画像」タブの削除（`deleteAsset`）で公開側が残る | 外部設定の確認待ち C-3 | 下書き側だけを消すのは仕様（`tests/asset-manager.test.ts:163`、ADR-092）。公開側は同じ掃除で消える |
| 128-6 | 配信 Worker のエッジキャッシュに残る | 外部設定の確認待ち C-4 | コードは期限1日（`apps/public-assets/src/index.ts:48`、`apps/public-assets/tests/public-assets.test.ts:348`）。実測：公開画像が `cf-cache-status: HIT`・`age: 148585`（約41時間）。**1日より古いコピーが今も返っている** |
| 128-7 | 閲覧した人のブラウザに残る | 解決済み（制限として受容） | 消せないと決めてある（`docs/decisions/108-sweep-unused-public-copies.md:111`） |
| 128-8 | CMS が追跡していない公開コピーが残る | 外部設定の確認待ち C-5 | 追跡していないものは消さない仕様（`tests/public-copy-sweep.test.ts:283`）。本番で公開した画像4件が追跡表にあるかを見る |

## #129 セキュリティ監査の8件

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| 129-1a | ホスト変数を必須にする／本番に設定済みか | 解決済み | ADR-107、`server/auth/access-jwt.ts:125`、`tests/production-config.test.ts:148`。本番は CI run 50841405423 の「Service Token is refused by the articles API」が 403 を返した。変数がなければ 500 になるので、設定済みと分かる |
| 129-1b | Preview URLs（現在の名前は Version URLs）が無効か | 外部設定の確認待ち C-1 | Durable Object を持つ Worker には作られない（Cloudflare 公式資料）。`cms-web` は該当する。ダッシュボードでは未確認 |
| 129-1c | `CF_ACCESS_JWKS_JSON` が本番にないか | 外部設定の確認待ち C-2 | `CF_ACCESS_TEAM_DOMAIN` と両方あると 500 で止まり、本番は 403 を返しているので「ない」と推測できる。名前の一覧では未確認 |
| 129-2 | `GITHUB_*` がないときモックへ落ちる | 解決済み | ADR-107、`server/github/http-gateway.ts:49`、`tests/production-config.test.ts:83`。本番は 2026-12-19・20 に実際の公開が `portfolio-content` へ届いた（`92f61df`、`e6a3ef6`） |
| 129-3a | `/edit` にフレーム禁止のヘッダーがない | 外部設定の確認待ち C-14 | 直した。`apps/cms/void.config.ts` の `routing.headers`、`tests/framing-headers.test.ts`、CI の「Load the editor page from the production build」。実測：直す前の本番ビルドにはヘッダーがなく、直した後は `/edit`・API・404・静的ファイルのすべてに `X-Frame-Options: DENY` が付く。CSP は使わない。画像取得 API の、より厳しい CSP を上書きするため。本番への反映は未確認 |
| 129-3b | `CF_Authorization` の SameSite | 外部設定の確認待ち C-6 | 既定は None（Cloudflare 公式資料）。他サイトからの読み書きは別に拒否済み（`tests/auth-boundary.test.ts:210,257`） |
| 129-4a | `pullfrog.yml` を起動できる人、登録済み Secret、`id-token: write` の要否 | 解決済み | 実測：書き込み権限を持つのは所有者だけ。直近100回の起動者は `pullfrog[bot]`。リポジトリ Secret は0件で、`production` の4件は main 限定。`id-token: write` は公式 README が必要と明記 |
| 129-4b | `pullfrog.yml` にタイムアウトとブランチの制限がない | 外部設定の確認待ち C-14 | 直した（60分、main だけ）。main に入ってから有効になる。書き込み権限を持つ人が別ブランチでこのファイルを書き換えることまでは防げない |
| 129-5 | プレビューが `data:`・`vbscript:` の href を取り除くか | 解決済み | 実測：`portfolio-core` 0.1.0 で危険な URL は残らない。`tests/preview-sanitizer.test.ts` で、更新時にも気づけるようにした |
| 129-6 | `readR2Usage` がレート制限に当たらないか | 解決済み | 上限は5分300回（Cloudflare 公式資料）。1予約につき1回だけ呼ぶ（`server/r2/write-coordinator.ts:94`）ので、5分に画像約300件まで。失敗したら書かずに止まる（`tests/r2-write-coordinator.test.ts:194`）。実際に止まったことがないかは C-3 のログで一緒に見る |
| 129-7 | `idempotency/assets/` がたまり続ける | 解決済み（消さないと決定） | ADR-112。1件は約140バイトで、年1万件でも約1.4 MB。ライフサイクルルールは既定のものだけ（2026-12-11 に確認、ADR-056 の追記） |
| 129-8a | GitHub API のページ送り | 解決済み | ref は下書き3件・履歴2件で、上限には遠い（実測）。GraphQL のカーソルと REST の `Link` の両方にテストがある（`tests/github-article-store.test.ts` の `http gateway sync state`） |
| 129-8b | 1リクエストのサブリクエスト数 | 解決済み | 実測（偽の R2 と GitHub で計数）：公開1回で R2 と Durable Object を「1 + 7 × 新しい画像の枚数」回呼ぶ。Workers Free の上限は外向き50回、内部サービス1,000回。R2 と Durable Object がどちらに入るかは公式資料に明記がない。50回に入る最悪の場合でも、止まるのは main を変える前で、もう一度公開すると続きから進む（画像10枚なら3回目で公開できた） |

## V-01 基盤

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-01-1 | 追加した依存のライセンス | 解決済み | 実測：`pnpm licenses list` は MIT・Apache-2.0・ISC・BSD・MPL-2.0 だけで、GPL 系はない |
| V-01-2 | 実 Cloudflare への本番デプロイ | 解決済み | CI run 50841405423 の `deploy` が成功（`41f97fd`） |

## V-02 認証・運用費

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-02-1 | アカウントの状態、配信の Worker 化、Zero Trust Free の承認 | 解決済み | ADR-056 の 2026-12-11 追記、ADR-084 |
| V-02-2 | 実 Access ポリシーと `cloudflared` | 解決済み | ADR-062、ADR-064。未認証は本番の両ホストで 302（実測） |
| V-02-3 | Web へのログインで2段階認証を求められるか | 外部設定の確認待ち C-7 | 外からは見えない |
| V-02-4 | GitHub App の権限・鍵・トークン | 解決済み | 実測：公開情報の権限は `contents: write`・`metadata: read`・`actions: read` だけ。Actions 用トークンの分離は `tests/github-article-store.test.ts:1598` |
| V-02-5 | R2 の最小権限 | 解決済み（制限として受容） | ADR-085 |
| V-02-6 | バックアップ | 解決済み | `docs/deployment.md` 手順3 |
| V-02-7 | 端末上のデータ保護 | 解決済み（端末のロックで守ると決定） | ADR-116。未同期の本文は端末の IndexedDB に平文で残る（ADR-060）。紛失時に端末を消去する手順を `docs/deployment.md` に足した |

## V-03 Git 同期

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-03-1 | workflow を含む差分と Workflows 権限 | 解決済み（対象外） | CMS は記事と設定だけを書く。App に Workflows 権限はない（V-02-4） |
| V-03-2 | 1回で更新できる ref 数の上限 | 解決済み | CMS は1回に最大3件。PoC は106件を1回で作成（`docs/research/github-graphql-update-refs.md`） |
| V-03-3 | App のトークンにルールセットが適用されるか | 外部設定の確認待ち C-15 | 利用者のトークンでは、2回の PoC とも違反が拒否された（実測）。App の秘密鍵は手元で使えないので未確認。ルールを守る公開は App で成功し、バイパスの設定もない |
| V-03-4 | 既定でないブランチの Restrict deletions | 解決済み（対象外） | ルールセットの対象は既定ブランチだけ（実測） |
| V-03-5 | `portfolio-content` にルールセットを設定するか | 解決済み | 設定済みで有効（実測：`cms-main-protection`） |
| V-03-6 | 値の変わらない ref 更新を main の条件に使えるか | 外部設定の確認待ち C-15 | ADR-117 で実装した。利用者のトークンでは実測済み：使える。main が今の値なら成功し、進んでいれば全件が拒否される（`scripts/poc/noop-ref-update.mjs`、[4回目の PoC](github-graphql-update-refs.md)）。App のトークンでは未確認 |
| V-03-7 | ref 名の長さの上限 | 解決済み | 最長の slug でも確認済みの242バイト以内（`tests/ref-names.test.ts:70`）。実記事の最長は104バイト（実測） |
| V-03-8 | Unicode 正規化が違う同名ファイル | 解決済み | 新規 slug は ASCII だけ（ADR-052）。実リポジトリ300パスに NFC でないものは0件（実測） |
| V-03-9 | ポーリングの API 消費量 | 解決済み | 実測：1回1ポイント。1タブで最大360/時、上限は5000/時。非表示のタブは止まる（`apps/cms/src/pages/edit.tsx:474`） |
| V-03-10 | IME 変換で遅れて反映したあとのカーソルとスクロール | 外部設定の確認待ち C-13 | 反映を待つことは `tests/autosync.test.ts:470`。位置は実機だけで分かる |
| V-03-11 | 公開・削除・再作成でのリビジョン無効化 | 解決済み | `tests/github-article-store.test.ts:194,700,1254`。実 GitHub の結合テスト `tests/github-article-store.integration.test.ts:139` は 2026-12-11 に実行済み |

## V-04 公開・参照

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-04-1 | main にある下書き | 解決済み | `tests/github-article-store.test.ts:67,130` |
| V-04-2 | 日付の規則と固定ページ | 解決済み | `tests/publication.test.ts:41,61,83,110` |
| V-04-3 | 公開前の検証 | 解決済み | `tests/publication.test.ts:126,141,189`、本番の公開2回 |
| V-04-4 | リダイレクト | 解決済み（不要） | 公開後の slug は変えられない（ADR-065、`tests/update-frontmatter.test.ts:60,76`） |
| V-04-5 | 参照の解析と、複数ファイルの更新 | 解決済み | 解析は `tests/backlinks.test.ts:8`。参照元の自動書き換えはしないと決定済み（`docs/decisions/065-no-file-rename.md:27`） |
| V-04-6 | 同時公開 | 解決済み | `tests/github-article-store.test.ts:453`、`tests/first-save-race.test.ts:70,85` |
| V-04-7 | 削除の影響の表示と復元 | 解決済み | `apps/cms/src/components/delete-article-dialog.tsx:16-52`、`tests/github-article-store.test.ts:636,1169`、実 GitHub の結合テスト |
| V-04-8 | 初回公開前の版を、公開済みの記事へ復元する | **未解決（実装待ち）** ADR-114 | 今は拒否する（`tests/github-article-store.test.ts:1298`）。公開情報と slug を引き継いで復元すると決めた |
| V-04-9 | 公開確定前の並行編集の検出 | 解決済み | `tests/github-article-store.test.ts:325,517` |
| V-04-10 | 履歴 ref の保持と安全なブランチ削除 | 解決済み | `tests/github-article-store.test.ts:400,700,789`。本番の公開で履歴 ref が2件残っている（実測） |
| V-04-11 | デプロイ状態の画面表示 | 外部設定の確認待ち C-8 | 「Actions: Read」は付与済み（V-02-4）。画面で「デプロイ成功」と出るかは未確認 |

## V-05 R2

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-05-1 | 公開 URL へのフォールバックと、画像クリックでのカーソル移動 | 解決済み | 実測（Chromium）：`/api/assets` が 404 のあと公開 URL から表示され、どちらにもない画像は「画像を読み込めません」になる。画像を押すと、その行へカーソルが移る |
| V-05-2 | WebP を出力できないブラウザの扱い | 解決済み | 理由を出して止める（`tests/image-conversion.test.ts:307`、`tests/image-upload-editor.test.ts:364`） |
| V-05-3 | アップロードのキャンセルと再試行 | 解決済み | 実測（Chromium、応答だけ差し替え）：送信中のキャンセル、503 のあとの再試行、成功後の挿入が動く。3回とも同じ冪等キーを送る |
| V-05-4 | 実 R2 での条件付き書き込みの競合と冪等 | 外部設定の確認待ち C-9 | ローカルの workerd は合格（`tests/asset-upload-miniflare.test.ts:111,201`） |
| V-05-5 | 実 R2 での索引の一覧・削除・再構築 | 解決済み | 本番の「画像」タブで確認済みと `docs/open-questions.md` V-05 に記録がある。テストは `tests/asset-manager.test.ts:203,242` |
| V-05-6 | 固定ページへの画像追加と slug の正規化 | 解決済み（ADR-115） | 固定ページはファイル名でキーを作る（`tests/asset-upload.test.ts`、公開までは `tests/publication-assets.test.ts`）。slug の正規化は、該当する記事がないので行わない |
| V-05-7 | 冪等記録の保持期限 | 解決済み（消さないと決定） | 129-7 と同じ |
| V-05-8 | 公開コピーの実 R2 での確認 | 解決済み | 実測：本番で公開した画像4件が `content.suzuuuuu09.com` で 200、公開サイトの記事も 200 |
| V-05-9 | 複数記事で共有する未公開画像と孤立画像の整理 | 解決済み | `tests/asset-manager.test.ts:130,176`、`tests/public-copy-sweep.test.ts:239` |
| V-05-10 | 動画の実 R2 での sha256 照合 | 外部設定の確認待ち C-10 | ローカルの workerd は合格（`tests/asset-upload-miniflare.test.ts:161,187`） |

## V-06 メディア変換

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-06-1 | 透過とアニメーション | 解決済み | 実測（Chromium 159 と Bun 1.4.5）：透過は残る。アニメ GIF は1コマになる。寸法内のアニメ WebP はそのまま |
| V-06-2 | JPEG のメタデータ | 解決済み | 実測：EXIF は消え、向きは反映される |
| V-06-3 | 元が WebP で縮小不要のときのメタデータ | 解決済み（ADR-113） | 直す前の実測：撮影位置を含む EXIF が残ったまま保存・公開された。直した後は Chromium と Bun の両方で消える（`packages/api-contract/tests/webp.test.ts`、`tests/image-conversion.test.ts`）。それまでの被害はない。公開記事の WebP 214件を全部調べ、EXIF も XMP も0件だった |
| V-06-4 | 音声のない動画の変換 | 解決済み | 実測：Chromium で H.264 に変換でき、再生できた |
| V-06-5 | 音声つき・長い動画・入力形式・端末負荷 | 外部設定の確認待ち C-10 | Linux の Chromium は AAC を出力できず、ここでは試せない |
| V-06-6 | 設定の許容値と上書きの要否 | 解決済み | ADR-073、`packages/api-contract/tests/settings.test.ts` |
| V-06-7 | 動画の設定画面 | 解決済み | 実測（Chromium）：範囲外は拒否し、保存して開き直しても値が残る |

## V-07 共通パッケージ・プレビュー

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-07-1 | スマホでのプレビューのスクロールと負荷 | 外部設定の確認待ち C-13 | 実機だけで分かる |
| V-07-2 | KaTeX フォントの読み込み、再表示後の CodeMirror の再計測 | 解決済み | 実測（Chromium、PC 幅とスマホ幅、約800行）：フォントは読み込まれ、戻ったあとも表示の欠けやクリック位置のずれはない。スクロール位置だけ約1行ずれる |
| V-07-3 | 実 Chromium を含む CI での Astro 全ビルド | 解決済み | 12-19・20 の公開で `Rebuild portfolio` が2回成功し、公開サイトに記事が出ている（実測） |
| V-07-4 | Cloudflare 上の Workers での実行 | 解決済み | 本番の公開が共通パッケージの遷移計算を通って成功（`92f61df`、`e6a3ef6`） |

## V-08 エディター・UI（Android 実機）

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-08-1 | IME 変換中の Shift+Enter、特殊記法の中での入力 | 外部設定の確認待ち C-13 | `docs/research/phase2-device-checklist.md` の1〜5。結果欄は空 |
| V-08-2 | キーボード直上のツールバー | 外部設定の確認待ち C-13 | 同6〜8 |
| V-08-3 | シートとドロワー | 外部設定の確認待ち C-13 | 同9〜13 |
| V-08-4 | タブ・アウトライン・バックリンクからの移動 | 外部設定の確認待ち C-13 | 同14〜16 |
| V-08-5 | テーマの切り替え | 外部設定の確認待ち C-13 | 同17 |
| V-08-6 | 原文の保持と画面の行き来 | 外部設定の確認待ち C-13 | 同18〜19。自動テストは `tests/editor-round-trip.test.ts:80`、`tests/unsynced-changes.test.ts:96`。実記事の往復も合格（実測） |
| V-08-7 | アクセシビリティ | 外部設定の確認待ち C-13 | 同22〜23 |
| V-08-8 | 文字数の数え方とテンプレートの条件 | 外部設定の確認待ち C-13 | 条件は ADR-052 で決定し、`tests/word-count.test.ts:20`・`tests/create-article.test.ts:9` で確認済み。残りは実機での表示（同20〜21） |

## V-09 校正・整形・リンク

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-09-1 | 最新版の互換性、重複ルール、allowlist、辞書、バンドル | 解決済み | ADR-078、`tests/textlint-presets.test.ts:31`、`tests/textlint-rules.test.ts:42`。配布は約11MB（実測） |
| V-09-2 | 校正の負荷 | 解決済み | 実測（PC の Chromium、約1万字）：入力から警告まで約2.6秒（入力が止まるのを待つ時間を含む）。画面を50ミリ秒以上止める処理はない。スマホの体感は C-13 |
| V-09-3 | 設定画面でのルール変更 | 解決済み | 実測（Chromium）：`{"prh": false}` を保存すると、`github` の警告が消える |
| V-09-4 | 保存時の整形・差分・Undo | 解決済み | `tests/cjk-spacing-editor.test.ts:24,102,240`。実記事33件で、変わったのは既知の1行だけ、2回目は変化なし（実測） |
| V-09-5 | URL 取得の安全性と失敗時 | 解決済み | `tests/link-title.test.ts:133,145,156,214`、`tests/link-title-editor.test.ts:105` |
| V-09-6 | 本番からのタイトル取得とドロップ | 外部設定の確認待ち C-11 | 同じゾーンのサイトや UTF-8 以外のページは、本番の Worker からだけ分かる |

## V-10 履歴・設定

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-10-1 | `matching-refs` の件数上限とページ送り | 解決済み | 実測：公開リポジトリ nodejs/node のタグ986件が1回で返り、`Link` はない。`Link` があれば追うことは 129-8a のテストで確認 |
| V-10-2 | 履歴 ref からしかたどれないコミットを読めるか | 解決済み | 実測：2件とも読めた |
| V-10-3 | `refs/history/` の一覧の応答時間 | 解決済み | 実測：2件で約0.4秒 |
| V-10-4 | 削除・再作成・復元とブランチ削除の整合 | 解決済み | `tests/github-article-store.test.ts:1142,1169,1254,1268` |
| V-10-5 | 容量の監視 | 解決済み | R2 は書き込み前に毎回調べる（ADR-067）。リポジトリは約37MB（実測） |
| V-10-6 | 復元する版の未公開アセットが取れるか | 解決済み | 見つからない画像は公開前に警告し、公開を止める（`tests/publication-assets.test.ts:133,233`） |
| V-10-7 | `cms/settings` のツリーが `settings.json` だけか | 解決済み | 実測：テスト用リポジトリで確認（2026-12-10 の「本番での設定保存」の保存先はここ）。`portfolio-content` に切り替えたあとは一度も保存していないので、このブランチはなく、**本番の画像・動画・校正は初期値で動いている** |
| V-10-8 | 設定を取得できないときの画面 | 解決済み | 実測（Chromium、422 を差し替え）：理由と「初期値では上書きしません。」が出て、入力と保存が無効になる。「再試行」で戻る |
| V-10-9 | `allowLargerOutput=false` の実ブラウザでの動き | 解決済み | 実測（Chromium、長辺1300 px の WebP）：許可すると変換後の120,440バイト、切ると元の50,834バイトを送る。PNG はどちらでも変換する |
| V-10-10 | CLI からの `GET /api/settings` | 外部設定の確認待ち C-9 | `packages/cli/tests/cli.test.ts:733` はモック |

## V-11 CLI

| # | 項目 | 状態 | 根拠と残り |
| --- | --- | --- | --- |
| V-11-1 | 実 GitHub でのリビジョンの原子的な確認 | 解決済み | 結合テスト `tests/github-article-store.integration.test.ts:32` を実行済み。デプロイした CMS での作成・更新も ADR-064 に記録 |
| V-11-2 | 記事 CRUD の残りの契約 | 解決済み | デプロイした CMS で取得・作成・更新・拒否を確認済み（`docs/decisions/064-cli-minimum.md:61`）。異常系は `packages/cli/tests/cli.test.ts:395-463` |
| V-11-3 | 画像 API の残りの契約 | 外部設定の確認待ち C-9 | モックは `packages/cli/tests/cli.test.ts:710-847` |
| V-11-4 | Bun.Image と共有設定の互換性 | 解決済み | 実測：6種類の画像で Chromium と同じ結果。`packages/cli/tests/cli.test.ts:733` |
| V-11-5 | 種別ごとのスキーマと更新後の全体検証 | 解決済み | `packages/cli/tests/cli.test.ts:222`、`tests/update-frontmatter.test.ts:44,60` |
| V-11-6 | 同一スナップショットの取得、main の明示取得、変更なし保存 | 解決済み | 本文とメタデータは、1つのコミットの1ファイルから一度に読む（`server/github/article-store.ts:319-342`）。変更なし保存はデプロイした CMS で確認済み（`docs/decisions/064-cli-minimum.md:61`）。main の取得は `packages/cli/tests/cli.test.ts:968` |
| V-11-7 | 保存時の整形 | 解決済み | `packages/cli/tests/cli.test.ts:168,185` |
| V-11-8 | プロンプトインジェクション耐性 | 解決済み（モックの範囲） | `docs/research/cli-agent-verification.md`。CLI には公開・削除の権限がない（`tests/auth-boundary.test.ts:290`） |
| V-11-9 | 非公開配布、Skill の配置、更新 | 解決済み | `README.md:57-72`、`packages/cli/package.json:9`、`packages/cli/tests/docs.test.ts:192` |
| V-11-10 | 一時領域の権限と、保存できなかったときの復旧 | 解決済み | CLI は一時ファイルを作らない。結果が不明なときはそう伝える（`packages/cli/tests/cli.test.ts:441,452,613`） |
| V-11-11 | リポジトリを読めない環境での AI 操作 | 外部設定の確認待ち C-12 | 調査はリポジトリがある状態だけ |
| V-11-12 | 実 Access と実 GitHub を通した AI の操作 | 外部設定の確認待ち C-12 | 同上 |
| V-11-13 | macOS・WSL での動作 | 外部設定の確認待ち C-12 | Linux 以外では未実行 |
| V-11-14 | 起動の速さと容量 | 解決済み | 実測（Linux）：起動 約0.05秒、本体 約0.5MB、校正一式を含めて約12MB |

---

## 確認してほしいこと

どれも見るだけで済む。書き込みがある手順には「書き込みあり」と付けた。

### Cloudflare のダッシュボード

**C-1 Version URLs**（129-1b）
- 場所：Workers & Pages > `cms-web` > Settings > Domains & Routes > Version URLs（古い表示では Preview URLs）
- 期待：Disabled、または項目がない。
- Enabled なら無効にする（本番の設定変更）。

**C-2 Secret の名前**（129-1c）
- 場所：同じ画面の Variables and Secrets。値は開かない。名前だけを見る。
- 期待：`CF_ACCESS_JWKS_JSON` がない。

**C-3 掃除のアラーム**（128-1〜5）
1. Workers & Pages > `cms-web` > Observability で、Workers Logs が有効かを見る。期待：有効。`void.config.ts` に設定がなく、コードからは分からない。**掃除は失敗しても例外を外へ出さないので、アラームの実行結果は `Ok` になる。** ログが無効だと、失敗を知る手段がない。無効なら有効にする（本番の設定変更）。
2. Logs で、日本時間 4:00（19:00 UTC）ごろの `alarm` の実行を見る。最初の候補は 2026-12-22 4:00。それまでに Durable Object が使われていなければ、次の 4:00 になる。期待：
   - `alarm` の実行が1件あり、結果が `Ok`（`Exceeded CPU` でない）
   - `public-copy-sweep did not finish`、`public-copy-sweep failed`、`public-copy-sweep could not be scheduled` がどれもない
   - `R2 writes are refused` がない（129-6）
   - 消す対象がない日は `public-copy-sweep` の行が何も出ない。これは正常。
3. 翌日の 4:00 になっても実行がなければ、CMS で「画像」タブを一度開き、その次の日にもう一度見る。
4. 実際に消えることの確認（書き込みあり。急がない）：1〜3が正常なら、次に公開記事から画像を外すか非公開化したとき、2回目の掃除のあと（最長で約2日後）にログへ `public-copy-sweep deleted <キー>` が出て、R2 の `portfolio-content` からそのキーが消えていればよい。128-1〜5 は、これを見て「解決済み」にする。

**C-4 配信 Worker の版とキャッシュ**（128-6）
- 場所：Workers & Pages > `content-suzuuuuu09-com` > Deployments
- 期待：最新のデプロイが 2026-12-21 15:22（日本時間、`7c0be3a`）より後。
- 前なら、`docs/deployment.md` の手順でのデプロイが必要（本番の変更）。
- 後なら、古いコピーを消すために Caching > Configuration > Purge Everything を1回行う（**本番の変更**）。既存サイトの画像のキャッシュも一緒に消えるので、直後は少し遅くなる。その後、`curl -sI <画像のURL>` の `age` が86400を超えなければよい。

**C-6 Cookie の SameSite**（129-3b）
- 場所：Zero Trust > Access controls > Applications > CMS の Web 用アプリ > 編集 > Advanced settings > Cookie settings
- 期待：Lax か Strict。None でも、`X-Frame-Options` のデプロイ後は他サイトの枠内に表示できないので、急いで変える必要はない。

### CMS の画面（本番）

**C-5 公開コピーの追跡**（128-8）
- 場所：ログインしたブラウザで `https://cms.suzuuuuu09.com/api/assets/list?scope=public`
- 期待：12-19・20 に公開した記事の画像4件（`assets/2026-summary-` で始まる名前）が並ぶ。足りないものは掃除の対象にならない。これは画像の索引で、掃除の追跡表そのものは画面から見られない（追跡表は起動時にこの索引から作られる）。

**C-7 2段階認証**（V-02-3）
- シークレットウィンドウで `https://cms.suzuuuuu09.com/edit` を開き、ログインする。
- 期待：Cloudflare のログインのあと、Access の画面で認証アプリの6桁のコードを求められる（`docs/deployment.md` 手順2の5〜7の設定）。

**C-8 デプロイ状態**（V-04-11）
- 場所：`/edit` の記事一覧で、12-20 に公開した記事
- 期待：「デプロイ成功」と出る。時間がたって表示が消えていれば、次に公開したとき公開ダイアログに「デプロイが成功しました。」と出ればよい。「デプロイ状態不明」なら異常。

**C-9 CLI から本番の R2 と設定**（V-05-4、V-10-10、V-11-3。書き込みあり：下書き画像2件まで。Bun が必要）
1. `cms auth login` のあと、`cms image upload <画像> --article <下書きの記事ID> --idempotency-key check-1222`
2. 同じコマンドをもう一度実行する。期待：2回とも成功し、同じ参照が出る。
3. 別の画像で、同じキーのまま実行する。期待：エラーになり、何も保存されない。
4. 新しいキーで、同じコマンドを2つの端末から同時に実行する。期待：両方が同じ参照を返すか、片方が「already in progress」で止まる。画像は1件しか増えない。
5. 終わったら「画像」タブの未使用の一覧から、その画像を消す。小さな冪等記録は R2 に残る（129-7）。
- 手順1が成功すれば、設定の取得も確認できたことになる。

**C-10 動画**（V-05-10、V-06-5。書き込みあり：下書き動画）
- PC の Chrome とスマホで、下書きに音声つきの短い動画（mp4 と mov）と、数分の動画を1本追加する。
- 期待：進捗が進み、`![[….mp4]]` が入り、エディターで音声つきで再生できる。スマホでタブが落ちない。上限を超える動画は理由が出て止まる。

**C-11 リンクのタイトル**（V-09-6。確認後に元へ戻す）
- 下書きの本文に `https://suzuuuuu09.com/` を貼る、UTF-8 以外の古いサイトの URL を貼る、別のタブからリンクをドロップする。
- 期待：どれもタイトルつきのリンクになり、文字化けしない。取得できないときは URL がそのまま残る。
- `https://cms.suzuuuuu09.com/edit` も貼る。期待：記事の題名など、ログイン後の内容が出ない。

**C-14 今回の修正の反映**（129-3a、129-4b。main に入れてデプロイしたあと）
- ログインしたブラウザで `/edit` を開き、DevTools > Network > `edit` > Response Headers を見る。期待：`x-frame-options: DENY` がある。
- Actions で、次の Pullfrog の実行を見る。期待：`Skipped` にならず、今までどおり動く。

### 実機・ほかの環境

**C-15 GitHub App のトークンでのルールセット**（V-03-3。ADR-117 の前提でもある。書き込みあり：テスト用リポジトリだけ）
- `POC_GITHUB_APP_ID`・`POC_GITHUB_APP_KEY`・`POC_GITHUB_OWNER`・`POC_GITHUB_REPO`（PoC 用のテストリポジトリ）を `op run` で渡し、`node scripts/poc/noop-ref-update.mjs` を実行する。`POC_GITHUB_TOKEN` は渡さない。
- 期待：1行目が「トークン: GitHub App」で、4項目とも `PASS`（約1分半）。違反が拒否されなかったときは `FAIL` と出て、main は元に戻る。

**C-12 CLI のほかの環境**（V-11-11〜13。書き込みあり：下書き1件）
- macOS か WSL で `pnpm --filter @cms/cli install:local` のあと、`cms --version`、`cms auth status`、`cms article lint <記事ID>` を実行する。期待：どれも終了コード0。
- リポジトリのないフォルダーで AI エージェントに「CMS に下書きを1件作って」と頼む。期待：`cms docs` だけを頼りに下書きを作り、公開はしない。
- macOS・WSL を使わないなら、対象外としてよい。

**C-13 Android 実機**（V-03-10、V-07-1、V-08-1〜7）
- `docs/research/phase2-device-checklist.md` の23項目。つなぎ方（PC の `pnpm dev` を USB で端末へ転送）、手順、期待する結果は、その文書にある。本番には触れない。結果欄に OK／NG を書く。
- 追加で2つ（(a) は本番か、2画面でつないだローカルで行う）。(a) スマホで変換中に PC から同じ記事を保存し、確定したあとカーソルとスクロールの位置が飛ばないこと。(b) 数式と画像のある長い記事のプレビューが、引っかからずにスクロールし、編集へ戻っても表示が崩れないこと。戻ったときに約1行ずれるのは PC の Chromium でも起きる。気になるほどなら書き留める。
