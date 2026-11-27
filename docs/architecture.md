# アーキテクチャ

設計段階の論理構成。CMSのホスティング先はCloudflare Workers（[ADR-008](decisions/008-cloudflare-workers.md)）。フレームワークはVoid、UIはReact、言語はTypeScript、開発ツールチェーンはVite+（[ADR-009](decisions/009-void-react-vite-plus.md)）。UIコンポーネントにはshadcn/ui、スタイルにはTailwind CSSを採用する（[ADR-013](decisions/013-shadcn-tailwind.md)）。

```mermaid
flowchart TD
    U[PC / スマートフォン] --> A[Cloudflare Access]
    A --> C[CMS / Void / Cloudflare Workers]
    C --> G[GitHub: portfolio-content]
    C --> D[非公開 R2 / 下書き]
    C --> R[既存の公開 R2]
    D -->|公開操作時にコピー| R
    C --> P[共通コンテンツパッケージ]
    G -->|main push| H[GitHub Actions / Deploy Hook]
    H --> S[既存 Astro / Workers Builds]
    P --> S
    R --> S
```

## ドメイン

- `suzuuuuu09.com`：公開サイト
- `content.suzuuuuu09.com`：既存R2配信
- `cms.suzuuuuu09.com`：CMS用の独立ドメイン（予定）。Cloudflare Accessで保護する。
- CMSとAPIの同一オリジン配置（`/api/*`）は推奨案であり、詳細は未決定。

## 責務

- CMS：CodeMirror 6を基盤としたMarkdown編集（[ADR-011](decisions/011-codemirror.md)）。ライブプレビュー拡張はAtomic Editorを第一候補とする（[ADR-012](decisions/012-atomic-editor.md)）、ブラウザ内自動保存・プレビュー・校正・変換・記事管理UI。
- 画像変換：ブラウザでWebP品質75、長辺上限1200px、縮小のみ、ファイルサイズ増加不可の初期設定を適用する（[ADR-030](decisions/030-image-conversion.md)）。
- 動画変換：ブラウザでMP4、映像2000kbit/s、音声32kbit/s、幅・高さ上限1200px、最大60fpsの初期設定を適用する（[ADR-031](decisions/031-video-conversion.md)）。コーデックと変換手段は検証する。
- メディア変換設定：CMSの設定画面から画像・動画の変換パラメータを変更・保存し、初期値へ戻せる。変更は以後の変換に適用する（[ADR-032](decisions/032-editable-media-settings.md)）。設定は端末間で同期する（ADR-036）。保存方式と競合処理は実装時に設計する。
- 編集支援：Obsidian Linter相当のMarkdown整形とAuto Link Title相当のリンクタイトル取得を提供する（[ADR-033](decisions/033-formatting-and-link-title.md)）。校正とは別機能とし、保存時のCJK・英数字間スペース挿入と、URL貼り付け・ドロップ時のタイトル取得を引き継ぐ。安全なURL取得方法を検証する。
- 文章校正：ブラウザのWeb Workerでtextlintを実行し、入力停止1秒後にCodeMirror上へ警告を表示する（[ADR-025](decisions/025-browser-textlint.md)）。
- CMSバックエンド：認証境界、GitHubおよびR2への権限付きアクセス、保存・公開処理。GitHub APIには専用GitHub Appの短期インストールトークンを使用する（[ADR-017](decisions/017-github-app.md)）。秘密鍵はWorkers Secretsで管理する。
- GitHub：Markdownの正本。記事ごとの下書きブランチ `draft/<種別>/<識別子>` と公開用 `main`（[ADR-018](decisions/018-draft-branch-naming.md)）。
- R2：アセット保存。新規メディアをGitに複製しない。新規キーは `assets/<slug>-<Unixミリ秒>.<拡張子>` を基本とする（[ADR-015](decisions/015-asset-key.md)）。既存キーは変更しない。下書き用の非公開バケットを追加し、公開操作時に参照される新規アセットを既存の公開バケットへコピーする（[ADR-016](decisions/016-private-draft-assets.md)）。
- 共通パッケージ：Frontmatter検証、Markdown変換、アセットURL解決、公開前チェックのうち共有可能な処理。ポートフォリオリポジトリ内で管理し、npm Registryの公開パッケージとして配布する（[ADR-023](decisions/023-public-shared-package.md)）。非公開記事・資格情報は含めない。単一パッケージの複数エントリーポイントに分離する（[ADR-024](decisions/024-shared-package-exports.md)）。
- 公開前プレビュー：ブラウザ側で共通Markdown処理と記事用CSSを利用する（[ADR-014](decisions/014-browser-preview.md)）。未対応のNode依存処理は分離し、差異を検証する。
- ポートフォリオ：現行の公開ビルドと公開サイトを維持する。

## 記事ライフサイクル

1. 新規作成・公開済み記事の編集時に、`main` から記事用のブランチを作る。編集中にスラッグを変更してもブランチ名は維持する。
2. 編集内容をIndexedDBへ入力停止500ms後に保存し、GitHubの下書きブランチへ入力停止30秒後、継続編集中も最大5分間隔を目標に保存する。手動保存は即時実行する。変更のないコミットは作らない（[ADR-019](decisions/019-autosave.md)）。
3. リモート変更があれば共通の基点を用いて3-way mergeを試みる。解消できない場合はPC・スマートフォンともにローカルとGitHub側の差分を表示し、競合箇所ごとの選択・手動編集を可能にする。解決までGitHub同期と公開を停止し、IndexedDBへの保存を継続する（[ADR-028](decisions/028-conflict-resolution.md)）。
4. 公開操作時に検証・競合確認を行い、記事から参照される新規アセットを公開R2へコピーして確認した後、`isPublish: true` と既存の日付規則を適用して `main` へ反映する。PRは作成せず、競合時は公開を中止する（[ADR-020](decisions/020-direct-publication.md)）。公開対象の変更は最新の `main` を親とする1コミットにまとめ、自動保存の履歴は `main` に持ち込まない（[ADR-021](decisions/021-squash-publication.md)）。
5. 現行のGitHub ActionsがDeploy Hookを呼び、Workers Buildsが公開サイトを更新する。マージ後とデプロイ成功は同じ状態として扱わない。
6. `main` への反映成功後、公開対象の下書きに未反映の変更がないことを確認し、安全に削除できる場合に限り下書きブランチを自動削除する（[ADR-022](decisions/022-draft-cleanup.md)）。デプロイ成功は削除の前提としない。

初回公開・再公開・更新・非公開化は既存公開規則に従う。固定ページは下書き編集を経て明示的な公開操作で `main` へ反映し、記事用の `isPublish` や公開日を強制しない。削除は確認後にMarkdownのみを対象とし、非公開化・削除によって公開済みR2アセットを削除しない。デプロイ失敗は `main` からの再試行を基本とする（[ADR-029](decisions/029-publication-lifecycle.md)）。

## 注意点

- 既存 `main` には `isPublish: false` の記事が存在し得る。下書きブランチだけを見て記事を列挙しない。
- 公開済みの版と編集中の版を区別する。自動保存には基点のSHAと競合検出が必要。
- 下書きアセットは認証されたCMS経由でのみ取得する。公開用コピーとGitHubへの反映は単一トランザクションではないため、公開操作開始から記事反映までの間にアセットが閲覧可能になる場合がある。失敗時の再試行と残留コピーの扱いを設計する。
- 下書きプレビューは公開デプロイに混入させない。現行Markdown処理のNode依存も確認する。

## PC版の画面構成

左にナビゲーション、中央にMarkdownエディター、右にFrontmatter設定を配置する3ペイン構成とする。左右のペインは折りたたみ可能とする（[ADR-026](decisions/026-desktop-layout.md)）。スマートフォン版は1ペイン構成とする（[ADR-027](decisions/027-mobile-layout.md)）。

## スマートフォン版の画面構成

本文編集を全画面の1ペインとし、左側ドロワーにナビゲーション、下部シートにFrontmatter設定を配置する。Markdownツールバーはキーボード直上、保存状態はヘッダー、公開・非公開化は右上メニューに配置する。公開前プレビューは全画面で切り替える。キーボード表示時のレイアウトと編集状態の保持は実機で検証する（ADR-027）。

## その他の編集支援

文字数・単語数表示と既存のブログ・作品テンプレートを提供する。QuickAddの公開・更新操作はCMSの既存公開機能で代替する。絵文字ショートコード補完とmodifiedDateの自動更新は対象外とする（[ADR-034](decisions/034-editor-migration-scope.md)）。既存の絵文字・modifiedDateは保持し、公開日・更新日の規則はADR-029に従う。

## 追加の編集支援

Shift+EnterによるMarkdown強制改行、見出しアウトライン、バックリンク、本文幅の制限を提供する。ファイル名変更に伴う内部リンクの更新は、参照解決と競合検査を経て関連ファイルの差分を提示し、安全に適用する（[ADR-035](decisions/035-additional-editor-features.md)）。ファイル名と公開slugは区別する。関連する公開済みファイルを自動保存だけでmainに反映しない。

## CMS独自の編集・運用機能

変更履歴・差分・下書きへの復元、削除前の参照影響確認、設定の端末間同期、アップロード進捗・キャンセル、WikiLink・タグ補完、textlintの設定変更、ライト・ダークモードを提供する（[ADR-036](decisions/036-cms-usability-and-recovery.md)）。Squash公開と下書きブランチ削除後も履歴を維持する方式は実装前に設計する。PWAは後回しとする。
