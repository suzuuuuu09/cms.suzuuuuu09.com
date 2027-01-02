# Architecture Decision Records

現行の設計判断は81件。旧ADR-001〜036・046・093・095は判断履歴として保持する。文書整理は機能変更・実装完了を意味しない。

## 現行ADR

2027-01-02 に、下書きと履歴の正本をGitHubからD1へ移した（[ADR-124](124-drafts-in-d1.md)）。それより前のADRにある「GitHubの下書き」「下書きref」「履歴ref」「GitHubへの同期」は移す前の記述なので、保存先はADR-124に従う。公開した記事（`main`）と設定の保存先はGitHubのまま変わらない。

| ADR | 内容 | 状態 |
| --- | --- | --- |
| [037](037-platform-and-scope.md) | 対象範囲・技術スタック・費用 | Accepted |
| [038](038-authentication-and-security.md) | 認証・API権限・秘密情報管理 | Accepted |
| [039](039-draft-sync-and-conflicts.md) | 自動保存・競合解決（下書きをGitHubに置くことはADR-124で置き換え） | Accepted |
| [040](040-publication-and-references.md) | 公開ライフサイクル・内部リンク整合性（履歴refと下書きブランチの扱いはADR-124で置き換え） | Accepted |
| [041](041-media-storage-and-conversion.md) | R2・画像動画変換・アップロード | Accepted |
| [042](042-shared-package-and-preview.md) | 共通パッケージ・公開前プレビュー | Accepted |
| [043](043-editor-and-responsive-ui.md) | Markdown編集・レスポンシブUI・編集支援 | Accepted |
| [044](044-lint-and-link-title.md) | 文章校正・Markdown整形・リンクタイトル | Accepted |
| [045](045-history-and-settings.md) | 変更履歴・復元・端末間設定同期（履歴をGit refに置くことはADR-124で置き換え） | Accepted |
| [047](047-cli-design.md) | CLIの機能・認証・インターフェース設計（下書きの正本をGitHubとすることはADR-124で置き換え） | Accepted |
| [048](048-phase0-monorepo-and-api-boundary.md) | Phase 0 モノレポ構成・API境界・認証検証方式 | Accepted |
| [049](049-phase1-portfolio-core-design.md) | Phase 1 共有パッケージ設計とドメイン分離 | Accepted |
| [050](050-editor-poc-atomic-editor.md) | Atomic Editor採否のPoC基準と結果 | Accepted |
| [051](051-public-cms-repository.md) | CMSリポジトリの公開 | Accepted |
| [052](052-article-template-and-word-count.md) | 記事テンプレートによる新規作成と文字数・単語数の表示 | Accepted |
| [053](053-frontmatter-raw-and-form.md) | Frontmatter の原文正本とフォーム編集 | Accepted |
| [054](054-article-references.md) | 記事参照の補完とバックリンク | Accepted |
| [055](055-draft-and-history-refs.md) | 下書き ref・履歴 ref の命名と下書きライフサイクルの識別（refの作成・更新・読み取りはADR-124で置き換え。IDの形式は現行） | Accepted |
| [056](056-zero-cost-configuration.md) | 費用が発生しない構成 | Accepted |
| [057](057-history-refs-over-rest.md) | 履歴 ref の読み取りを REST で行う（ADR-124で置き換え。今の履歴はD1から読む） | Accepted |
| [058](058-auth-poc-timing.md) | 認証PoCを実環境への接続前に行う | Accepted |
| [059](059-github-article-store.md) | GitHub上の記事ストアとリビジョンの契約（下書きの読み書きはADR-124で置き換え。`main` の読み書きは現行） | Accepted |
| [060](060-autosync-polling-and-conflict-resolution.md) | 自動同期・軽量ポーリング・3-way merge による競合解決 | Accepted |
| [061](061-draft-discard-history-and-restore.md) | 下書きの破棄・変更履歴・復元の振る舞い（`updateRefs` での破棄と、履歴の外のコミットの読み取りはADR-124で置き換え。版の範囲の一部はADR-126で置き換え） | Accepted |
| [062](062-early-access-and-deploy.md) | 認証PoCと自動デプロイをCLIの実装前に行う | Accepted |
| [063](063-duplicate-article.md) | 記事の複製 | Accepted |
| [064](064-cli-minimum.md) | CLI の最小機能 | Accepted |
| [065](065-no-file-rename.md) | ファイル名の変更を提供せず、公開した記事の slug を固定する | Accepted |
| [066](066-settings-storage.md) | 設定を専用ブランチに保存し、競合時は利用者が選ぶ | Accepted |
| [067](067-r2-write-reservations.md) | R2 の使用量を直近31日で数え、予約を取り消さない | Accepted |
| [068](068-r2-image-upload.md) | 画像（WebP）を非公開R2へ冪等にアップロードするAPI | Accepted |
| [069](069-r2-asset-download.md) | 非公開R2のアセットを認証付きで取得するAPI | Accepted |
| [070](070-browser-image-upload-ui.md) | エディターからの画像アップロードUI（選択・貼り付け・ドロップ、ブラウザ変換、参照挿入） | Accepted |
| [071](071-editor-image-display.md) | エディター内画像表示（Obsidian形式の埋め込みをブロックウィジェットで表示し、認証付き取得から公開URLへフォールバックする） | Accepted |
| [072](072-r2-asset-index-and-orphan-cleanup.md) | R2アセットの索引・一覧・孤立判定・削除・再構築（PR 1 は API、Web UI は PR 2） | Accepted |
| [073](073-settings-schema-and-api.md) | 設定スキーマ・設定API・設定画面UI（専用ブランチへの条件付き保存、PR 2 で画像変換へ反映） | Accepted |
| [074](074-preview-in-editor.md) | エディターへの公開前プレビュー組み込み（ヘッダーの切替でその時点の本文を1回だけ共有パッケージのブラウザ描画で表示する） | Accepted |
| [075](075-cjk-spacing-on-manual-save.md) | 手動保存時のCJKスペース整形とゼロ幅スペースの削除（「保存」ボタンでだけ本文を整形し、件数表示と1回の取り消しで差分確認に代える） | Accepted |
| [076](076-link-title-on-paste.md) | URL貼り付け・ドロップ時のリンクタイトル取得（Web限定の取得APIとSSRF・サイズ制限、エディターでのリンク置き換え） | Accepted |
| [077](077-cli-image-upload.md) | CLIの画像アップロードとBunでの変換（`cms image upload` だけをBunで動かし、保存済みの画像設定で変換する） | Accepted |
| [078](078-browser-textlint.md) | ブラウザでのtextlintの実行方式（script-compilerで生成したWeb Workerを入力停止1秒後に実行し、CodeMirrorに警告を表示する） | Accepted |
| [079](079-cli-docs-and-agent-skill.md) | CLIの同梱ドキュメント（`cms docs`）と共通Agent Skill（詳細はバイナリ同梱のドキュメントに集約し、Skillは配置しない） | Accepted |
| [080](080-browser-video-upload.md) | ブラウザでの動画変換とアップロード（mediabunnyでMP4/H.264/AACへ変換し、本文をバッファせずR2へ流して申告SHA-256を照合させる） | Accepted |
| [081](081-cli-local-lint.md) | CLIのローカル校正（Webと同じ生成ワーカーをworker_threadsで動かし、本文は送らず設定だけ取得する） | Accepted |
| [082](082-publication-on-github-store.md) | GitHub記事ストアでの公開・非公開化・削除（遷移はportfolio-coreで計算し、main更新・履歴ref作成・下書き削除を1回の`updateRefs`で行うことはADR-124で置き換え） | Accepted |
| [083](083-publication-assets-and-deploy-status.md) | 公開時のアセットのコピーとデプロイ状態の表示（公開用R2へ予約付きでコピーし、Actionsの実行をRead権限だけで読む） | Accepted |
| [084](084-public-asset-worker.md) | 公開アセットの配信用Worker（`/assets/<ファイル名>`だけをR2の`get`1回とCache APIで配信し、切り替えは承認後） | Accepted |
| [085](085-other-project-r2-tokens.md) | 別のプロジェクトのR2書き込みトークンを残し、R2の費用0円は保証しない | Accepted |
| [086](086-ux-hardening-after-production.md) | 本番接続後のUI/UX見直し（ルートの旧PoC画面の削除、別タブ編集中は読み取り専用、保存失敗中だけ離脱確認、デプロイ結果をタブの間だけ一覧に残す、日本語のエラー表示、スマホの押す場所） | Accepted |
| [087](087-phone-editor-compact-chrome.md) | スマホの編集画面の操作部分を減らす（上部を1行に、画像・動画はキーボード直上のツールバーだけ、ツールバーは1行で横スクロール） | Accepted |
| [088](088-ink-and-indigo-visual-system.md) | 編集画面と記事一覧の配色と文字組み（藍と墨、保存状態を色と文字で、本文16px・行間1.8、標準書体のまま） | Accepted |
| [089](089-phone-first-screens.md) | 残りの画面をスマホ主体で整え要素を減らす（ダイアログは下からのシート、主な操作は下端、色の役割、選択状態の統一、説明は畳む、部品の見た目を定数に） | Accepted |
| [090](090-phone-editor-single-bar.md) | スマホの編集画面を1段の上部と本文だけに（保存ボタンは状態の表示が兼ねる、「⋯」にまとめる、ツールバーは編集中だけ、リンクは下線だけ） | Accepted |
| [091](091-cli-docs-english-and-discovery.md) | CLIドキュメントの英語化と発見可能性（同梱ドキュメントとSkillは英語、各topicに `description` を付け、`cms --version` とヘルプ・エラーから `cms docs` へ案内する） | Accepted |
| [092](092-asset-index-key-and-scope.md) | asset_index の行を (key, scope) で識別する（公開で同一キーが両スコープに共存するため、単一主キーによる相互上書きを複合主キーと移行で解消する） | Accepted |
| [094](094-asset-key-random-suffix.md) | 新規アセットキーに8桁16進のランダムサフィックスを付ける（同じミリ秒の並列アップロードの衝突を避け、旧形式も受け付ける） | Accepted |
| [096](096-release-bytes-of-failed-r2-writes.md) | R2 に何も残らなかった失敗では予約した bytes を戻す（ADR-067 の例外。Class A は戻さない） | Accepted |
| [097](097-inline-title-above-body.md) | 本文の上に大きめのタイトル欄を置く（Frontmatter の `title` に読み書きし、本文と一緒にスクロールする） | Accepted |
| [098](098-save-shortcut-keeps-local.md) | Ctrl+S / Cmd+S は整形と端末への保存だけにする（サーバーへは自動保存で送る。送り先はADR-124でD1に変更。保存ボタンは即時同期のまま） | Accepted |
| [099](099-mobile-feel-and-sheet-motion.md) | スマホの操作感とシート・ダイアログの出入りの動き（タップの点滅・引っ張りを抑え、Button の押下とシートの出入りを CSS で動かし、theme-color をテーマに合わせる） | Accepted |
| [100](100-quiet-single-screen-editor.md) | 静かな1画面の記事作成画面（紙白と墨色の配色、PC もヘッダー1行、記事情報は既定で閉じる、書いているあいだは周りが引く、はっきり分かる動き） | Accepted |
| [101](101-first-save-race.md) | 下書きを作る保存は main を読み直し、再送ごとに新しいライフサイクルを開く（ADR-055 の再送の規則の例外。再送ごとに開くことはADR-124で置き換え、main の読み直しは現行） | Accepted |
| [102](102-show-markdown-image-source.md) | 画像だけの行はカーソルがないとき畳み、Obsidian と同じく画像だけを表示する（`![[...]]` の括弧のため Atomic Editor へ1行パッチ） | Accepted |
| [103](103-zen-theme-tokens.md) | 配色・角丸・影を Zen テーマの変数にそろえる（藍のアクセントは廃止、フォントは変えない、AA を満たさない値だけ変える。ADR-100 Decision 1 の配色を置き換え） | Accepted |
| [104](104-coss-ui-primitives.md) | 共通 UI 部品の高さ・角丸・状態表現を coss ui にそろえる（無効は opacity-64、入力欄のフォーカスは枠とリング、バッジとカードの影をなくす、ダイアログの下端を面にする） | Accepted |
| [105](105-quiet-article-list-rows.md) | 記事一覧の行から左の帯とピル型のバッジをなくす（開いている記事は塗りと太さ、状態は小さな文字、デプロイ失敗だけ赤いバッジ。ADR-100 Decision 9・14 の見た目を置き換え） | Accepted |
| [106](106-spacing-and-spelling-rules.md) | 全角文字の間のスペースと技術名の表記を校正する（ja-no-space-between-full-width と prh を初期設定に追加し、辞書29語を prh.yml に置く） | Accepted |
| [107](107-fail-closed-production-config.md) | 本番ビルドで GitHub・ホスト変数が欠けたら 500 で止める（判定は `import.meta.env.DEV`。ADR-059 の「どれも未設定ならモック」を本番ビルドについて置き換え） | Accepted |
| [108](108-sweep-unused-public-copies.md) | 使われなくなった公開コピーを1日1回の掃除で消す（CMSが追跡しているコピーだけを main と照合し、公開中は保護する。配信キャッシュの期限は1日。ADR-083 の「失敗しても削除しない」を置き換え） | Accepted |
| [109](109-search-article-bodies.md) | 記事の検索で本文も対象にする（一覧APIが読み込み済みの本文を Web へ渡してブラウザ内で検索し、GitHub API の呼び出しは増やさない。本文だけの一致は後に並べる） | Accepted |
| [110](110-sweep-by-durable-object-alarm.md) | 公開コピーの掃除を Cron Trigger ではなく Durable Object のアラームで実行する（Cron があると CI のデプロイが止まるため。翌日の分を先に入れ、失敗しても止まらない。ADR-108 の「実行」を置き換え） | Accepted |
| [111](111-editor-requires-header-slots.md) | 記事エディターはヘッダーの差し込み先を必須にし、従来の操作行をなくす（本番の画面は変えず、テストも本番と同じ差し込み口で描画する。ADR-100 の「差し込み口なしなら従来の操作行を出す」を置き換え） | Accepted |
| [119](119-allowed-phrases-in-settings.md) | 校正から除外する語句を設定画面で足せるようにする（`textlint.allow` を Web と CLI の校正に使う。正規表現は受け付けない） | Accepted |
| [120](120-cli-help-in-english.md) | CLIのヘルプを英語にする（ADR-091の「ヘルプは日本語のまま」を置き換える。エラーと実行結果は日本語のまま） | Accepted |
| [121](121-cli-tolerant-settings-and-doctor.md) | CLIは必要な設定だけを読み、環境の問題を `cms doctor` で確かめる（未知の設定は無視し、非互換の変更は `schemaVersion` で止める） | Accepted |
| [122](122-reset-publish-date-on-republish.md) | 再公開するときに公開日を今日へ変えられるようにする（確認画面で選んだときだけ。既定はADR-040のまま初回公開日を保持する） | Accepted |
| [123](123-career-in-profile.md) | 記事にならない経歴を profile.md で管理する | Accepted |
| [124](124-drafts-in-d1.md) | 下書きと履歴をCloudflare D1に保存する（公開した記事の正本はGitHubの main のまま。公開と削除はD1に記録してから反映し、その間は同じ記事の変更を断る。2027-01-02 に本番を切り替え済み。自動保存の版の残し方はADR-126で置き換え） | Accepted |
| [125](125-daily-d1-backup.md) | D1の下書きと履歴を、1日1回 `portfolio-content` の専用ブランチ `backup/d1` へ増えた分だけ書き出す（版ごとのファイルと一覧。掃除とは別のアラームで動かし、`mode` が `d1` のときだけ送る。本番での最初の書き出しは未確認） | Accepted |
| [126](126-version-retention.md) | 約1秒ごとの保存では、履歴の版を5分ごとに1つ残す（案2を採用。まとめるのは自動保存の印がある保存だけ。大きく減る直前、競合の解決、復元、公開、破棄は必ず残す。既存の版は消さない。端末側の約1秒保存と印の送信は実装済み、本番には未反映） | Accepted |
| [127](127-one-second-autosave-and-web-locks.md) | 書く手を止めて約1秒でサーバーへ保存し、編集できるタブを Web Locks で1つにする（端末の保存場所は変えずに送信中の内容を足す、応答が失われた保存を見分ける、裏に回ったタブは手放す、自動保存だけ `autosave: true` を送る。ADR-060 の間隔と複数タブ、ADR-093・095 を置き換え） | Accepted |

## 過去のADR（統合済み）

| ADR | 内容 | 状態・統合先 |
| --- | --- | --- |
| [001](001-personal-web-cms.md) | 自分専用Web CMSへの移行 | Superseded by [ADR-037](037-platform-and-scope.md) |
| [002](002-git-content-workflow.md) | GitHubを正本にする記事単位の編集・公開 | Superseded by [ADR-039](039-draft-sync-and-conflicts.md) |
| [003](003-markdown-editing-preview.md) | Markdownライブプレビューと公開前プレビューの分離 | Superseded by [ADR-043](043-editor-and-responsive-ui.md) |
| [004](004-r2-media.md) | 新規メディアのR2単独保存とブラウザ動画変換 | Superseded by [ADR-041](041-media-storage-and-conversion.md) |
| [005](005-shared-package.md) | 独立CMSとポートフォリオ側共通パッケージ | Superseded by [ADR-042](042-shared-package-and-preview.md) |
| [006](006-access-authentication.md) | Cloudflare Accessによる認証 | Superseded by [ADR-038](038-authentication-and-security.md) |
| [007](007-private-repository.md) | CMSの独立Privateリポジトリ | Superseded by [ADR-037](037-platform-and-scope.md) |
| [008](008-cloudflare-workers.md) | Cloudflare WorkersによるCMSのホスティング | Superseded by [ADR-037](037-platform-and-scope.md) |
| [009](009-void-react-vite-plus.md) | Void・React・Vite+の採用 | Superseded by [ADR-037](037-platform-and-scope.md) |
| [010](010-zero-additional-cost.md) | 追加固定費0円と課金の事前承認 | Superseded by [ADR-037](037-platform-and-scope.md) |
| [011](011-codemirror.md) | CodeMirror 6をMarkdown編集の基盤に採用 | Superseded by [ADR-043](043-editor-and-responsive-ui.md) |
| [012](012-atomic-editor.md) | Atomic Editorをライブプレビュー拡張の第一候補に採用 | Superseded by [ADR-043](043-editor-and-responsive-ui.md) |
| [013](013-shadcn-tailwind.md) | shadcn/ui + Tailwind CSSの採用 | Superseded by [ADR-043](043-editor-and-responsive-ui.md) |
| [014](014-browser-preview.md) | ブラウザでの公開前プレビュー | Superseded by [ADR-042](042-shared-package-and-preview.md) |
| [015](015-asset-key.md) | スラッグとUnixミリ秒によるR2キー | Superseded by [ADR-041](041-media-storage-and-conversion.md) |
| [016](016-private-draft-assets.md) | 下書きアセットの非公開R2管理 | Superseded by [ADR-041](041-media-storage-and-conversion.md) |
| [017](017-github-app.md) | GitHub AppによるAPI認証 | Superseded by [ADR-038](038-authentication-and-security.md) |
| [018](018-draft-branch-naming.md) | 下書きブランチの命名規則 | Superseded by [ADR-039](039-draft-sync-and-conflicts.md) |
| [019](019-autosave.md) | IndexedDBとGitHubによる自動保存 | Superseded by [ADR-039](039-draft-sync-and-conflicts.md) |
| [020](020-direct-publication.md) | PRを経由しない記事公開 | Superseded by [ADR-040](040-publication-and-references.md) |
| [021](021-squash-publication.md) | 公開時のSquash相当コミット | Superseded by [ADR-040](040-publication-and-references.md) |
| [022](022-draft-cleanup.md) | 公開後の下書きブランチ削除 | Superseded by [ADR-040](040-publication-and-references.md) |
| [023](023-public-shared-package.md) | 共通パッケージの公開配布 | Superseded by [ADR-042](042-shared-package-and-preview.md) |
| [024](024-shared-package-exports.md) | 共通パッケージの複数エントリーポイント | Superseded by [ADR-042](042-shared-package-and-preview.md) |
| [025](025-browser-textlint.md) | Web Workerでのtextlint実行 | Superseded by [ADR-044](044-lint-and-link-title.md) |
| [026](026-desktop-layout.md) | PC版の3ペイン画面構成 | Superseded by [ADR-043](043-editor-and-responsive-ui.md) |
| [027](027-mobile-layout.md) | スマートフォン版の1ペイン画面構成 | Superseded by [ADR-043](043-editor-and-responsive-ui.md) |
| [028](028-conflict-resolution.md) | 端末間・GitHubとの競合解決 | Superseded by [ADR-039](039-draft-sync-and-conflicts.md) |
| [029](029-publication-lifecycle.md) | 公開・更新・非公開化・削除の規則 | Superseded by [ADR-040](040-publication-and-references.md) |
| [030](030-image-conversion.md) | 既存WebP画像変換プリセットの継承 | Superseded by [ADR-041](041-media-storage-and-conversion.md) |
| [031](031-video-conversion.md) | 既存動画変換設定の継承 | Superseded by [ADR-041](041-media-storage-and-conversion.md) |
| [032](032-editable-media-settings.md) | 画像・動画変換設定の変更機能 | Superseded by [ADR-041](041-media-storage-and-conversion.md) |
| [033](033-formatting-and-link-title.md) | Markdown整形とリンクタイトル取得の継承 | Superseded by [ADR-044](044-lint-and-link-title.md) |
| [034](034-editor-migration-scope.md) | その他のObsidian編集支援の移行範囲 | Superseded by [ADR-043](043-editor-and-responsive-ui.md) |
| [035](035-additional-editor-features.md) | 追加編集支援と内部リンク更新 | Superseded by [ADR-040](040-publication-and-references.md)、[ADR-043](043-editor-and-responsive-ui.md) |
| [036](036-cms-usability-and-recovery.md) | CMS独自の編集・復元・設定機能 | Superseded by [ADR-040](040-publication-and-references.md)、[ADR-041](041-media-storage-and-conversion.md)、[ADR-043](043-editor-and-responsive-ui.md)、[ADR-044](044-lint-and-link-title.md)、[ADR-045](045-history-and-settings.md) |
| [046](046-agent-cli.md) | 外部エージェント連携用CLI | Superseded by [ADR-047](047-cli-design.md) |
| [093](093-edit-lock-claimed-by-local-input.md) | 編集ロックはこのタブでの入力だけが主張する | Superseded by [ADR-127](127-one-second-autosave-and-web-locks.md) |
| [095](095-leave-confirmation-for-yielded-input.md) | 編集ロックを譲ったタブのメモリ上の入力にも離脱確認を出す | Superseded by [ADR-127](127-one-second-autosave-and-web-locks.md) |

## 運用

- `Proposed`、`Accepted`、`Superseded by ADR-XXX`、`Deprecated` を使用する。
- 判断を変更する場合は新ADRを作り、旧ADRに統合先を記す。削除・番号再利用はしない。次の番号は128。
- 仕様は要件、判断と理由はADR、実装順序は実装計画、未検証事項は未決定事項に記録する。Acceptedは実装済みを意味しない。
- [テンプレート](template.md)
