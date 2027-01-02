# 実装計画

作業の順番と進み具合は [#24](https://github.com/suzuuuuu09/cms.suzuuuuu09.com/issues/24) のチェックリストで管理する。詳しい内容と完了条件はこの文書を正とし、順序や範囲を変えるときは両方を更新する。

## 進捗

2026-12-07時点の推奨順序。現行ADR-037〜045・047〜084を前提とし、具体的な実装手段は検証結果に応じて調整する。

### Phase 0

- ローカル開発基盤とVoid/Vite+/Hono RPC/JWT境界のローカルPoCは完了。

### Phase 1

- 共通パッケージ `@suzuuuuu09/portfolio-core` の設計・切り出し・`pnpm pack`/Vite+ブラウザ・Workersローカル結合検証もローカル検証済み（当時はnpm未公開だったが、2026-12-10に`@suzuuuuu09/portfolio-core@0.1.0`を公開済み。[ADR-074](decisions/074-preview-in-editor.md)）。

### Phase 2

- エディターPoC（ADR-050）でAtomic Editorの採用を決定済み。
- モックストア上で実装済み：
  - 未同期の変更の再開。
  - 記事テンプレートによる新規作成。
  - 文字数・単語数表示（ADR-052）。
  - Frontmatterのフォーム編集とYAML直接編集（ADR-053）。
  - PC 3ペイン（幅1024px以上、左右折りたたみ）とそれ未満のドロワー・下部シートの画面基盤。
  - 記事一覧の検索（ID・タイトル・スラッグ・本文。本文だけの一致は後に並べる。ADR-109）・絞り込み（公開状態・タグ）・並び替え（更新日時・タイトル。条件はURLに保持）。
  - Shift+Enterの強制改行。
  - 端末設定に追従するライト・ダークモード（エディター配色と連動、端末ごとに保存）。
  - 右ペイン（スマホは下部シート）のタブ化とアウトライン。
  - バックリンク（API、ADR-054）。
  - `[[` による記事参照の補完とタグ候補。
  - スマホのキーボード直上ツールバー。
- 本文幅はAtomic Editorの既定（70ch）を使う。
- 残りは実機確認。

### 下書きの保存先の移行（ADR-124）

- 2027-01-02 に、下書きと履歴の正本をGitHubからD1へ移した。結果、まだ確かめていないこと、残る段階は[移行手順](d1-migration.md)にある。下の Phase 3・5 にあるGitHubへの下書きの保存（自動保存・手動保存）、下書きブランチ・下書きref・履歴refの記述は、移す前の実装の記録である。そのコードは段階7までリポジトリに残るが、本番では使っていない。

### Phase 3

- GitHub上の記事ストア（一覧・取得・新規作成・下書きブランチへの保存、リビジョンの検証、`updateRefs` の再送と競合判定。ADR-059）を偽GitHubの単体テストとテストリポジトリへの結合テストで確認済み。
- 自動同期・軽量ポーリングのPR 1（`GET /api/articles/sync-state`、IndexedDB最大5秒と基点保持・内容一致自動解消、GitHub直列自動保存・手動保存、10秒共通ポーリング・IME変換中保護、401/503/404・複数タブ保護）とPR 2（`node-diff3`による`body`/`frontmatterRaw`独立の3-way merge、統合後Frontmatterの検証、専用競合解決ビュー・途中状態のIndexedDB保持、解決後409時の再マージ。ADR-060）も単体/DOMテスト上で実装済み。
- 変更履歴・復元（下書きの破棄を含む）は振る舞いを[ADR-061](decisions/061-draft-discard-history-and-restore.md)で決め、3つのPRで①下書きの破棄（`POST /api/articles/discard`、Web限定、破棄前の未同期の変更の保存、履歴refの作成と下書きrefの削除の原子的な更新）、②履歴の一覧・版の表示・差分（`GET /api/articles/history`・`/history/versions`・`/version`、記事一覧の「破棄・削除済み」の絞り込み `removed=true`、ライフサイクルごとに折りたたむ履歴ビューと、エディターの現在の内容との左右並べの差分。いずれもWeb限定。詳細はADR-061の追記）、③復元（`POST /api/articles/restore`、Web限定、復元前の未同期の変更の保存、他端末の保存と重なったときの差分の再確認、破棄・削除済みの記事の復元。詳細はADR-061の③の追記）を偽GitHubの単体テスト・モックストア・DOMテスト上で実装済み。
- ②の読み取りと③の書き込みのテストリポジトリでの確認は、結合テストを資格情報つきで実行するまで未確認。
- 記事の複製（`POST /api/articles/duplicate`、Web限定。[ADR-063](decisions/063-duplicate-article.md)）も、偽GitHubの単体テスト・モックストア・DOMテスト上で実装済み。
- 残りの推奨順序は、認証PoCと自動デプロイ（[ADR-062](decisions/062-early-access-and-deploy.md)）→ CLIの最小機能（[ADR-064](decisions/064-cli-minimum.md)）で、いずれも実装済み。
- 改名時のリンク更新は[ADR-065](decisions/065-no-file-rename.md)で対象外とした。
- 端末間設定同期（R-24）は同期対象が揃うPhase 4へ移し、テーマは既存の端末ローカル保存を維持する。
- 認証PoC（実Access・`cloudflared`・Zero Trust Freeの申し込み承認）と自動デプロイは、CLIの最小機能の前に行う（ADR-062）。

### Phase 4

- R2の書き込み調整役が実装・デプロイ済み（手元で検証済み、2026-12-09に初回デプロイ済み、ADR-067）。
- 画像（WebP）を非公開R2へアップロードするAPI（`POST /api/assets`、ADR-068）と、保存した画像を認証付きで取得するAPI（`GET /api/assets?key=...`、ADR-069）を偽R2の単体テスト・HTTPテスト・ローカルworkerdでの確認まで実装した。
- エディターからの画像アップロードUI（画像ボタン・貼り付け・ドロップ、ブラウザでのWebP変換、進捗・キャンセル・再試行、成功時の `![[ファイル名]]` 挿入。[ADR-070](decisions/070-browser-image-upload-ui.md)）も、偽の変換・偽の送信でのDOMテストまで実装した。
- 2026-12-09 に非公開バケット `cms-draft-assets` を作成・`DRAFT_ASSETS` バインディングと Secret を設定し、本番での実ブラウザ画像アップロード（WebP 変換）と認証付き取得（`GET /api/assets`）の表示を確認済み。
- エディター内画像表示（Obsidian形式の埋め込みをブロックウィジェットで表示し、下書き形式は認証付き取得を先行して公開URLへ1回フォールバックする。[ADR-071](decisions/071-editor-image-display.md)）も、DOMテストまで実装し、本番 `https://cms.suzuuuuu09.com/edit` でのエディター内画像表示を確認済みである。
- R2アセットの索引・一覧・孤立判定・削除・再構築のAPI（[ADR-072](decisions/072-r2-asset-index-and-orphan-cleanup.md)）はPR 1として単体/HTTPテストまで実装し、そのWeb UI（エディター右ペインの「画像」タブ。ADR-072のPR 2）もDOMテストまで実装した。
- 本番 `cms-web` での「画像」タブ・索引再構築・一覧・挿入・未使用削除の実環境確認は完了済みである。
- 復元する版が参照する未公開画像が下書きの索引にあるかの確認（警告のみで復元は止めない）も、DOMテストまで実装した。
- 端末間設定同期は[ADR-073](decisions/073-settings-schema-and-api.md)のPR 1として、設定スキーマ（`settings.json`・許容値・初期値）、GitHub専用ブランチ `refs/heads/cms/settings` への条件付き読み書きストアとモックストア、`GET /api/settings`（Web・CLI）と `PUT /api/settings`（Web限定）のAPIを単体・HTTP・認証境界テストまで実装した。
- PR 2の設定画面UI（編集画面ヘッダーの設定ボタンから画像設定と動画設定を編集する）と`convertImageFile`への反映もDOMテストまで実装した。
- 本番 `https://cms.suzuuuuu09.com/edit` で、設定ダイアログからの設定の保存（実GitHubの`refs/heads/cms/settings`への保存）、保存した画像設定（画質・長辺）のアップロード時の画像変換への反映、2端末での競合（409）時の差分表示と選択を確認済みである（2026-12-10）。
- 公開前プレビュー（[ADR-074](decisions/074-preview-in-editor.md)）は、編集画面ヘッダーの切替でその時点の本文を1回だけ共有パッケージのブラウザ描画で表示する形までDOMテストで実装し、本番 `https://cms.suzuuuuu09.com/edit` で表示を確認済みである（2026-12-10。スマホでのスクロール・KaTeXフォントの読み込み・端末負荷は未検証。依存はnpm公開版`0.1.0`固定）。
- 残る確認は、`cms/settings`ブランチのツリーが`settings.json`だけであることのGitHub上での目視確認、取得失敗（`422 INVALID_SETTINGS`）時の画面動作、`allowLargerOutput=false`の実ブラウザでの挙動、CLIからの`GET /api/settings`である。
- Markdown整形（CJKと英数字の間のスペース）は[ADR-075](decisions/075-cjk-spacing-on-manual-save.md)で「保存」ボタンを押したときだけ実行すると決め、`@cms/api-contract/formatting`の純粋関数とエディターへの組み込みを単体/DOMテストまで実装した（実ブラウザ未検証、既存記事への適用結果は未確認）。
- リンクタイトルの取得（[ADR-076](decisions/076-link-title-on-paste.md)）も、単体/DOMテストまで実装し、本番 `https://cms.suzuuuuu09.com/edit` でURL貼り付けのリンク化とCtrl+Shift+Vの素の貼り付け、`global_fetch_strictly_public` 追加後の保存・画像表示を確認済みである（2026-12-10。ドロップ・UTF-8以外のページ・同じゾーンのURLは未検証）。
- CLIの本文保存も同じ関数で整形するようにした（単体テストまで）。
- CLIの画像アップロード（[ADR-077](decisions/077-cli-image-upload.md)）も、変換の部分を偽物に置き換えた単体テストまで実装した（Bunによる実際の変換は手元で確かめた範囲だけとし、本番では確認していない）。
- CLIの同梱ドキュメント（`cms docs`）と共通Agent Skillも、単体テストまで実装した。
- AIエージェントによる実操作はローカルのモック環境で検証したが、macOS/WSLでの確認、起動時間と配布容量の測定は未検証である（[調査](research/cli-agent-verification.md)、[ADR-079](decisions/079-cli-docs-and-agent-skill.md)）。
- 動画の設定画面はDOMテストまで実装したが実ブラウザでは未検証で、動画変換への反映は後続のPR（動画変換）で扱う。
- ブラウザでのtextlintによる校正（R-11、ADR-078）は、script-compilerで生成したWeb Workerを入力停止1秒後に実行してCodeMirrorに警告を表示する形までDOMテストで実装した（実ブラウザ未検証）。
- 設定画面でのルール変更（R-27）もDOMテストまで実装した（実ブラウザ未検証）。
- CLIのローカル校正（`cms article lint`。[ADR-081](decisions/081-cli-local-lint.md)）も、偽物の校正器に置き換えた単体テストと、生成した実ワーカーをNodeで動かす確認まで実装した（macOS・WSLでの動作と起動時間は未検証）。
- CLIの設定の読み取りの緩和、`cms doctor`、`article list --has-draft`、`article get --meta-only` / `--output`、`article lint --formatted`（[ADR-121](decisions/121-cli-tolerant-settings-and-doctor.md)）を単体テストまで実装した（本番のAPIで確かめたのは `cms doctor` だけ）。

### Phase 5・6

- Phase 5のサーバーとAPI契約は、GitHubストアとモックストアの純粋関数・単体テスト・HTTP認証境界テストまで実装済み（[ADR-082](decisions/082-publication-on-github-store.md)）：`POST /api/articles/publish`（既存。main更新・履歴ref作成・下書きref削除を1回の`updateRefs`で行う）、`GET /api/articles/publication-check`、`POST /api/articles/unpublish`、`POST /api/articles/delete`（いずれもWeb限定）。公開時の検証（`422 INVALID_FRONTMATTER`）、非公開化の`409 NOT_PUBLISHED`、削除の`409 NOT_ON_MAIN`、削除後の「破棄・削除済み」一覧と復元を含む。
- 公開時のアセットコピーとデプロイ状態の表示は[ADR-083](decisions/083-publication-assets-and-deploy-status.md)で決定し、偽R2・偽GitHub・DOMテストまで実装した。コピーは公開用バケット（`PUBLIC_ASSETS`、`void.config.ts`にPhase 6 の手順6-3で宣言済み）へ予約付きで main 更新の前に行い（`422 MISSING_ASSETS`、公開用バケット未設定や予約拒否のときは503）、公開前の確認にもコピー対象と見つからない画像を返す。デプロイ状態は `GET /api/articles/deploy-status`（Web限定）で GitHub Actions の実行を読み（403・404は `unknown`）、画面は10秒ごとに最大10分取得して、失敗時に GitHub の実行へのリンクを出す。再試行は GitHub の画面で行う。GitHub App への「Actions: Read」権限は2026-12-11に追加・承認した（権限がなければ状態は `unknown` になる。権限を足した後の実際の取得は未確認）。
- 使われなくなった公開コピーの1日1回の掃除（[ADR-108](decisions/108-sweep-unused-public-copies.md)）は、偽R2・偽GitHubの単体テスト、公開と掃除が重なる順序の総当たりまで確かめた。実行は Durable Object のアラームで行い（[ADR-110](decisions/110-sweep-by-durable-object-alarm.md)）、ローカルの workerd で削除・停止後の実行・失敗後の再設定まで確かめた。本番のアラームと実R2での動作は未確認。配信用 Worker のキャッシュ短縮は、利用者の承認後に手動でデプロイする。
- D1の下書きと履歴の1日1回のバックアップ（[ADR-125](decisions/125-daily-d1-backup.md)）は、手元のD1と偽GitHubで、書き出しと空のD1への復元まで確かめた。2027-01-02 に本番の `mode` を `d1` にした。動くにはDurable Objectのアラームも要る。アラームが入っているかと、本番での最初の書き出しは未確認。本物のGitHubへの書き出しと、本物のD1への復元は未確認。
- Phase 5のWeb UI（エディターの「公開」・公開済み記事の「更新を公開」・「非公開にする」・「削除」の確認ダイアログ、公開前のFrontmatter違反と参照の警告の表示、記事一覧の公開状態バッジ）も、DOMテストまで実装した（実ブラウザ未検証）。旧PoC画面は削除し、`/`は`/edit`へリダイレクトする（ADR-086）。公開は、編集画面の確認ダイアログを通る経路だけになる。
- Phase 5の完了条件（テスト環境で公開失敗・公開中のCLI編集・再試行・履歴ref保持・削除競合を検証し、既存の公開規則を維持できる）は、偽GitHubの単体テストと、テスト用リポジトリへの結合テスト（次の項目）で確認した。偽GitHubの単体テストで確認したのは次のとおりである。公開の失敗は `apps/cms/tests/github-article-store.test.ts` の「treats a publish whose answer was lost as published when GitHub applied it」（応答が失われたが実際には適用されていた場合は成功として扱う）と「reports 503 and changes no ref when GitHub keeps refusing a publish」（拒否が続いたときは503で、main・履歴ref・下書きrefがどれも変わらない）。公開中のCLI編集と再試行は同ファイルの「answers 409 when a CLI save lands during publishing, then publishes that text on retry」（公開は409でCLIの保存が残り、最新のリビジョンで公開し直すとCLIの編集内容がmainに入る）。履歴refの保持は「keeps the pre-publish draft head in history and serves its versions after publishing」（履歴refが公開前の下書きの先頭を指し、history APIで版が読める）。削除の競合は「answers 409 and keeps the file on main when the draft moves during deletion」（409でmainからファイルが消えない）。既存の公開規則は `apps/cms/tests/publication.test.ts` のpublication transitionsのテスト群（初回公開・更新・再公開・非公開化での `publishDate`／`updateDate`／`publishedOnce`）で確認済みである。
- テスト用リポジトリへの公開の結合確認は、`apps/cms/tests/github-article-store.integration.test.ts` に下書きの作成→publication-check→公開→deploy-status→非公開化→削除→removed一覧のケースを追加し、2026-12-11に資格情報つきで手元実行して、既存の2件とあわせて3件とも通った（`op run --env-file=.env -- pnpm test github-article-store.integration`。資格情報がなければスキップされる）。公開・非公開化・削除のmain更新では、いずれもGitHub Appのトークンによるpushでworkflowが起動して成功した。デプロイ状態は、AppにActions: Readがないため `unknown` だった。
- Phase 6は2026-12-11に本番へ接続した（記事の保存先は `portfolio-content`）。本番接続の手順と着手前に確かめたことは[公開とデプロイの手順](deployment.md#phase-6本番接続)にまとめた。手順1（費用0円の構成の確認）は2026-12-11に読み取りだけで行い、別のプロジェクトの R2 書き込みトークンは残すと決めた（[ADR-085](decisions/085-other-project-r2-tokens.md)）。Workers Builds が月の上限で止まることは確かめられず、未確認のまま進めると決めた（[ADR-056](decisions/056-zero-cost-configuration.md) の2026-12-11の追記）。同日に、手順2のうち Access の外からの `302`・Web 用のポリシーの2段階認証の設定・`cloudflared` での CLI 認証、手順3（`portfolio-content` を clone し最新の main を確認）、手順6-1、手順6-2のうち権限の追加を済ませ、配信用Workerのデプロイ設定（Wrangler、手動）を用意した。`portfolio-content`の記事32件に公開時の検証を書き込みなしで当て、止まる記事と参照の警告が0件、参照するアセット213件がすべて`assets/`にあることを確かめた。公開アセットの配信用Worker（[ADR-084](decisions/084-public-asset-worker.md)）を2026-12-11に本番へデプロイし、`content.suzuuuuu09.com` の配信を切り替えた（手順4）。`PUBLIC_ASSETS` への接続は本番接続の手順に含み、実R2でのコピーは新しい画像を含む記事を初めて公開したときに確かめる（未実施）。同日に手順5・6-2〜6-4を行い、本番の CMS を `portfolio-content` に接続した。経過と残り（2段階認証の確認、手順6-5の Web 画面での確認、手順6-6）は[公開とデプロイの手順](deployment.md#phase-6本番接続)にまとめた。

この計画は本番デプロイ・課金・公開・削除の実行許可ではない。

| フェーズ | 内容 | 主な完了条件 |
| --- | --- | --- |
| 0（ローカル完了） | Void + React + TypeScript + Vite+ + pnpmモノレポの初期化、shadcn/ui・Tailwind CSS v4、Vitest基盤、モック記事ストア、認証バイパスなしの実JWT検証・オリジン保護・Web UI/CLI共通Hono RPC境界（ADR-048） | ローカル開発・ビルド・lint・format・testが実行でき、実行方法がREADMEに記載されている |
| 1（ローカル検証済み） | 既存スキーマ・公開規則・Markdown処理・CSSの `@suzuuuuu09/portfolio-core` 切り出しと検証（ADR-049、`GLOSSARY.md` 整備） | ブラウザ/Workers向け依存とNode依存（OGP/`satteri` WASM）を切り分け、既存サイト回帰テスト・`pnpm pack` 検査・Vite+ブラウザ＋Tailwind v4ビルド、Workers向けバンドル静的検査とローカル`workerd`上のスモークを通過済み（Cloudflare上のデプロイ環境での実行とPlaywright環境での全Astroビルドは別途CI確認。npm公開は2026-12-10に`0.1.0`を公開済み） |
| 2 | PC・スマホの画面基盤、記事一覧（R-01のうち検索・絞り込み・並び替え。複製はPhase 3、削除・非公開化はPhase 5）、テンプレート、文字数・単語数表示、強制改行・アウトライン・バックリンク・本文幅、WikiLink・タグ補完、ライト・ダークモード、Frontmatter、CodeMirror 6・Atomic Editor、IndexedDB | テストデータで編集・再開でき、記事一覧の検索・絞り込み・並び替え、特殊記法の原文保持、日本語IME、スマホ操作を確認できる |
| 3 | API認証・認可・オリジン保護、GitHub App、記事取得、下書きブランチ、自動同期・軽量ポーリング・3-way mergeと競合解決（ADR-060）、変更履歴・復元（下書きの破棄を含む）、記事の複製（R-01、ADR-063）、認証PoCとテスト用リポジトリにつないだCMSの自動デプロイ（ADR-062）、CLIの最小機能（検索・記事取得・下書き作成・更新）、公開した記事のslugの固定（ADR-065。ファイル名の変更は対象外） | 認証・認可のテストを行い、Accessで保護したCMSへmainから自動デプロイでき、テスト用リポジトリまたはモックで並行編集、再試行、未同期データ保護、下書きの破棄（履歴refへの退避）と復元、記事の複製（slug必須・重複拒否）、CLIからWebの記事一覧・エディターへの自動反映、変更元記録・履歴復元・古いリビジョン拒否・同一スナップショット取得・変更なし保存・記事ID由来のブランチ命名・復帰時の再同期・競合時の未同期変更保護を確認できる |
| 4 | 画像・動画変換・設定画面・端末間設定同期（R-24、ADR-045・066）、R2アセット管理（ADR-056の書き込み上限を含む）・アップロード進捗・キャンセル、エディターからの画像アップロードUI（ADR-070）、ブラウザでの動画変換とアップロード（[ADR-080](decisions/080-browser-video-upload.md)。mediabunnyによる変換とストリームでのR2保存をDOM・単体・HTTP・Miniflareテストまで実装し、実ブラウザでの変換と実R2での照合は未検証）、エディター内画像表示（ADR-071。本番確認済み）、R2アセットの索引・一覧・孤立判定・削除・再構築APIとWeb UI（ADR-072。PR 1を単体/HTTPテストまで、PR 2の右ペイン「画像」タブをDOMテストまで実装済みで、本番 `cms-web` での実環境確認完了済み）、端末間設定同期のストア・APIと設定画面UI（ADR-073。PR 1を単体・HTTP・認証境界テストまで、PR 2の設定画面UI（画像設定と動画設定）と画像変換への反映をDOMテストまで実装済みで、画像については本番確認済みで、動画の設定画面はDOMテストまで実装したが実ブラウザでは未検証（変換への反映は後続のPR（動画変換）））、公開前プレビュー（[ADR-074](decisions/074-preview-in-editor.md)。DOMテストまで実装済みで、本番で表示を確認済み。スマホでのスクロール・KaTeXフォントの読み込み・端末負荷は未検証）、textlint・設定変更、Markdown整形・リンクタイトル取得、CLIのローカル校正・画像変換・アップロード | 設定の変更・保存・端末間同期・初期値への復元を確認し、非公開アセットの認証付き取得・記事間再利用、変換失敗、R2条件付き書き込み・冪等キーによる画像アップロード復旧、設定非互換時の拒否、Web/CLI間の保存時整形の一致、既存記事との表示差異、端末負荷を検証できる。ADR-056の書き込み上限として、すべてのR2書き込み経路（アップロード・マルチパート・公開時のコピー）がGraphQL Analytics APIでアカウント全体の使用量を取得し、「現在量＋書き込む分」が無料枠の80%を超える場合と使用量を取得できない場合に書き込みを拒否すること、Web UI・CLIのすべてのR2書き込み（冪等キーの記録を含む）が書き込み調整役（Durable Object）の予約を通ること、並行した予約が1件ずつ判定されること、GraphQL Analytics APIの値が古いまま複数回書き込んでも直近31日の予約がすべて判定に含まれること（ADR-067）、Workerを再起動しても台帳が残ること、索引の作り直しの`ListObjects`もページごとに予約を通り拒否されたら止まることをテストで確認できる |
| 5 | 公開・更新・非公開化・削除・参照影響チェック、アセットコピー、ブランチ整理、デプロイ状態 | テスト環境で公開失敗・公開中のCLI編集・再試行・履歴ref保持・削除競合を検証し、既存の公開規則を維持できる |
| 6 | Phase 3で設定したCloudflare Accessの本番接続前の見直し、認証・オリジン保護の再検証、権限・無料枠・バックアップ確認、ADR-056の費用0円構成（公開アセット配信のWorker化、GitHubの予算、Cloudflareの予算アラート）、接続前の各端末のサイトデータ削除（ADR-062）、本番接続 | 認証迂回や秘密情報漏えいを防止し、利用者の承認後に本番へ接続できる。ADR-056の構成として、アカウントがWorkers Freeであること、Workers Buildsが月の上限で止まること、R2へ直接読める経路（公開バケットのカスタムドメイン・`r2.dev`）が無効で公開アセットがWorker経由でしか読めないこと、Workerをルートで割り当てる場合はfail closedであること、R2の書き込みトークンが[ADR-085](decisions/085-other-project-r2-tokens.md)の基準を満たすこと、バケットの既定のストレージクラスがStandardでInfrequent Accessへ移すルールがないこと、GitHubの従量課金製品の予算が0ドルでStop usageであることを確認できる |

API認証・認可とオリジン保護はAPI実装時点から組み込み、本番接続時に初めて導入する構成にしない。GitHub GraphQLの条件付き複数ref更新は、2026-12-06のPoCで原子性・最小権限・`refs/heads/` 外のref作成の成立を確認した（[PoC結果](research/github-graphql-update-refs.md#poc-結果2026-12-06)）。同じPoCで、OIDの一致だけでは下書きライフサイクルを区別できず、作り直した下書きが旧ライフサイクル向けの更新で消えることも確かめ、対策を[ADR-055](decisions/055-draft-and-history-refs.md)で決めた。2回目のPoCで、ADR-055の対策でこの取り違えが拒否されることと、履歴用refの保持・一覧・復元が成り立つことを確かめた。ただしGraphQLでは`refs/history/`のrefを読めないため、履歴の読み取りはRESTで行う（[ADR-057](decisions/057-history-refs-over-rest.md)）（[PoC結果](research/github-graphql-update-refs.md#poc-結果2026-12-062-回目ライフサイクルと履歴-ref)）。PWAは初期リリース後に検討する。CLIはADR-047に従う。認証PoCでAccessのアプリ分離・禁止操作の拒否・cloudflaredの非対話動作を確認する。Phase 3はモックとテスト用リポジトリで進められ、ローカルのJWT境界はPhase 0で検証済みのため、復元と記事の複製は実環境を待たずに進める。認証PoCは、`cloudflared`を前提とするCLIの最小機能の前に行い、あわせてAccessで保護したCMSをテスト用リポジトリにつないで自動デプロイする。Zero Trust Freeの申し込みの承認（ADR-056）もその時点で得る（[ADR-058](decisions/058-auth-poc-timing.md)、[ADR-062](decisions/062-early-access-and-deploy.md)）。共通APIを利用し、Phase 3〜4で単体・モックAPI結合テスト、同梱ドキュメント・共通Agent Skill、リポジトリ外の任意の作業ディレクトリからのAIによる操作検証を進める。初期段階でMCPやCMS内蔵AIを実装しない。

## 実装前・導入時の確認

- textlintの既存パッケージ一覧と実際の設定JSONはADR-044に記録済み。導入時の最新安定版を使用し、既存設定との互換性を検証する。画像・動画の初期設定はADR-041で確認済み。変更・保存・復元機能もADR-041に従う。
- Obsidian Linter・Auto Link Titleの設定・初期動作はZIPで確認済み（ADR-044）。保存時整形と自動保存の整合、差分確認、URL取得の安全性を検証する。
- 互換性：Void/Vite+/pnpm、Atomic Editor、日本語IME、ブラウザ用Markdown処理、動画変換、textlintルール。
- 費用・セキュリティ：Cloudflareの契約と使用量、無料枠超過対策、Access、GitHub App、R2の権限と公開設定。
- 共通パッケージ：名前、ライセンス、公開ファイルの範囲、既存リポジトリへの変更と互換性。

## 進め方

PRとmainへのpushでは、GitHub Actions（`.github/workflows/ci.yml`）が `pnpm check`・`pnpm typecheck`・`pnpm test`・`pnpm build` を実行する。資格情報が必要な結合テストはCIではスキップされるので、手元で実行する。`check`が通らないとmainは更新できない。

初期段階はローカル・モック・テスト用データを使用する。本番のportfolio-contentやR2への書き込み、npm公開、DNS変更、課金設定、既存資産の移行は別途確認する。重要な設計変更はADRに記録し、検証済みのコマンドのみREADMEへ追加する。
