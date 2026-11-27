# 未決定事項

主要な設計判断はADR-001〜036で確定済み。以下は保留事項と実装時の検証項目であり、未確定の仕様を実装済みとして扱わない。textlintの既存パッケージ一覧は確認済み（ADR-025追記）。導入時の最新安定版を使用し、旧バージョンに固定しない。有効ルール・個別オプション・除外設定も利用者提供のJSONで確認済み（ADR-025追記）。画像・動画の初期変換設定はADR-030・031で確定済み。設定画面での変更はADR-032に従う。

| ID | 論点 | 検討内容 |
| --- | --- | --- |
| O-01 | ホスティング | Cloudflare Workersを採用（[ADR-008](decisions/008-cloudflare-workers.md)）。描画・校正処理の実行場所と実行環境の互換性はO-03・O-10で検証 |
| O-02 | 技術スタック | Void + React + TypeScript + Vite+ を採用（[ADR-009](decisions/009-void-react-vite-plus.md)）。エディター基盤はCodeMirror 6（[ADR-011](decisions/011-codemirror.md)）。ライブプレビュー拡張の第一候補はAtomic Editor（[ADR-012](decisions/012-atomic-editor.md)）。UIはshadcn/ui + Tailwind CSS（[ADR-013](decisions/013-shadcn-tailwind.md)）。IME・モバイル対応、既存Markdownとの互換性、ビルド互換性は要検証 |
| O-03 | プレビュー | ブラウザ描画を採用（[ADR-014](decisions/014-browser-preview.md)）。共通化範囲、Node依存処理の代替、表示差異、下書き保護を検証 |
| O-04 | アセットキー | スラッグ＋Unixミリ秒のフラットなキーを採用（[ADR-015](decisions/015-asset-key.md)）。衝突防止、固定ページの識別子、実R2との互換性を検証 |
| O-05 | 下書きアセット | 非公開R2バケットを採用（[ADR-016](decisions/016-private-draft-assets.md)）。認証付き配信、公開時コピーの再試行、失敗時の残留コピー、下書き側の整理・費用管理は要設計 |
| O-06 | メディア変換 | 画像は既存wbpプリセットを採用（[ADR-030](decisions/030-image-conversion.md)）。変換後のサイズ増加時の扱い、リサイズ例外、メタデータ処理は要検証。動画は既存FFmpeg Converterの設定を採用（[ADR-031](decisions/031-video-conversion.md)）。ZIPで既存動画の入力形式トグルと音声32kbit/sを確認済み。具体的なコーデック、ブラウザでの入力形式の対応範囲、ブラウザ互換性、端末負荷、失敗時挙動は要検証。変換設定は編集可能とする（[ADR-032](decisions/032-editable-media-settings.md)）。端末間同期を採用（ADR-036）。設定の永続化・競合処理・入力値の許容範囲は実装時に設計 |
| O-07 | Git操作 | GitHub Appを採用（[ADR-017](decisions/017-github-app.md)）。ブランチ命名規則を採用（[ADR-018](decisions/018-draft-branch-naming.md)）。自動保存間隔を採用（[ADR-019](decisions/019-autosave.md)）。PRを経由しない公開方式を採用（[ADR-020](decisions/020-direct-publication.md)）。Squash相当の公開コミットを採用（[ADR-021](decisions/021-squash-publication.md)）。main反映成功後の下書き削除を採用（[ADR-022](decisions/022-draft-cleanup.md)）。競合解決方針を採用（[ADR-028](decisions/028-conflict-resolution.md)）。具体的なマージ実装、安全な削除の並行制御、スラッグ未設定時の識別子と衝突処理は要検証 |
| O-08 | 公開フロー | 既存公開規則を維持（[ADR-029](decisions/029-publication-lifecycle.md)）。既存 `main` の下書きの列挙、日付規則、固定ページの個別スキーマ、デプロイ状態の取得・再試行を検証 |
| O-09 | 共通パッケージ | npm Registryでの公開配布を採用（[ADR-023](decisions/023-public-shared-package.md)）。単一パッケージ・複数エントリーポイントを採用（[ADR-024](decisions/024-shared-package-exports.md)）。名前、具体的なAPI・依存分割・リリース手順・既存コード移行は要検証 |
| O-10 | 校正 | Web Workerでのtextlint実行を採用（[ADR-025](decisions/025-browser-textlint.md)）。既存パッケージ一覧と実際の設定JSONはADR-025に記録済み。導入時の最新安定版と互換性、プリセット間の重複、allowlistの適用範囲、ブラウザ向けバンドル生成、辞書、スマホ負荷を検証 |
| O-11 | 認証・運用 | Accessのポリシーとオリジン保護、GitHub Appの権限・鍵管理、R2の最小権限、バックアップ |
| O-12 | UI | PC版は3ペイン構成を採用（[ADR-026](decisions/026-desktop-layout.md)）。スマートフォン版は1ペイン＋ドロワー方式を採用（[ADR-027](decisions/027-mobile-layout.md)）。具体的な画面遷移、ツールバーの項目、競合解決のUI詳細（ADR-028）、実機対応は実装時に検証 |
| O-13 | リポジトリ | 名称 `cms.suzuuuuu09.com` と Private は[ADR-007](decisions/007-private-repository.md)に従い設定済み。ライセンスは未決定 |
| O-14 | スラッグと削除 | 許容文字、既存slugとの互換性、変更時のリダイレクト、削除確認と復元 |
| O-15 | 費用管理 | 追加固定費0円を採用（[ADR-010](decisions/010-zero-additional-cost.md)）。既存Cloudflare利用量との合算、無料枠の監視・超過防止、依存ライセンスを確認 |
| O-16 | 編集支援 | Obsidian LinterとAuto Link Titleの継承を採用（[ADR-033](decisions/033-formatting-and-link-title.md)）。ZIPからLinterの有効ルール・保存時実行条件とAuto Link Titleの同梱コード上の初期設定を確認済み。自動保存との整合、差分・undo、URL取得の安全性、失敗時の動作、ブラウザ互換性は要検証 |
| O-17 | その他のObsidian機能 | [ADR-034](decisions/034-editor-migration-scope.md)で移行範囲を確定。文字数・単語数表示、blog/productテンプレートを継承し、QuickAddはCMSの公開・更新機能で代替。絵文字補完・modifiedDate自動更新・awardテンプレートは対象外。文字数の計数方法とテンプレートの適用条件は実装時に検証 |
| O-18 | 追加編集支援 | 強制改行、ファイル名変更時の内部リンク更新、見出しアウトライン、バックリンク、本文幅の制限を採用（[ADR-035](decisions/035-additional-editor-features.md)）。参照解析・複数ファイルの変更管理・公開時の整合性は要設計。グラフビュー、Canvas、デイリーノートは対象外 |
| O-19 | CMS独自機能 | [ADR-036](decisions/036-cms-usability-and-recovery.md)を採用。履歴の保持範囲・期間・保存方式（下書き削除との整合）、設定の保存先・競合処理、削除時の参照チェック、アップロードキャンセル・残留データ、textlint設定の変更可能範囲、テーマ設定を設計・検証する。PWAは後回し |

実装は[実装計画](implementation-plan.md)を参考に段階的に進める。費用・公開範囲・認証・不可逆な変更に関わる未決定事項は該当機能の実施前に確認し、設計変更が必要になった場合はADRへ記録する。
