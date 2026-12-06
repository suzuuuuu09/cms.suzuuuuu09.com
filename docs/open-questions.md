# 未決定事項・検証項目

現行ADR-037〜045・047〜054は合意済みで、Phase 0（基盤・Void×Hono RPC・ローカルJWT境界）および Phase 1（共通パッケージ `@suzuuuuu09/portfolio-core` のローカル切り出し・回帰試験・`pnpm pack`/Vite+検証）はローカル検証済み。Workers 向けは `workerd` 条件でのバンドルとローカル `workerd`（Miniflare）上の `fetch()` スモークまで検証済みで、Cloudflare 上へのデプロイ環境では未検証。Phase 2はエディターPoCでAtomic Editor採用を決定（ADR-050）、Phase 3〜6は未着手。既存Obsidianの設定確認は完了（Auto Link Titleは同梱コードの初期値）。以下は未決定・未検証事項の整理。採用済み仕様は [ADR一覧](decisions/README.md)、正準ドメイン語彙は [GLOSSARY.md](../GLOSSARY.md) を参照。

| ID | 領域 | 残る確認・設計 | 旧ID |
| --- | --- | --- | --- |
| V-01 | 基盤 | （Phase 0解決済み：pnpmモノレポ、Void/Vite+/pnpm/Workersローカルビルド互換、Web同一オリジン`/api/*`とCLI別1階層サブドメイン分離、`UNLICENSED`（リポジトリはPublic、ADR-051）と導入済み依存ライセンス）。残る確認：新規追加依存のライセンス確認、実Cloudflare本番デプロイ | O-01,02,13 |
| V-02 | 認証・運用費 | （Phase 0解決済み：APIコード上の無バイパス実JWT検証、Access `aud`/メール/Origin/ホスト境界、テスト鍵によるローカル検証）。残る確認：実Cloudflare Accessポリシー・`cloudflared`連携、GitHub App権限・鍵・トークン、R2最小権限、既存契約・使用量・無料枠監視、バックアップ、端末上データ保護 | O-11,15 |
| V-03 | Git同期 | （PoC解決済み：GitHub GraphQL `updateRefs`/`beforeOid` はContents write＋Metadata readの権限で複数refを原子的に条件付き更新でき、同時更新は1件だけ成功する。条件不一致の拒否は汎用エラーで区別できないため、エラー時はrefを読み直して判定する。OID一致では下書きの世代を区別できない。[PoC結果](research/github-graphql-update-refs.md#poc-結果2026-12-06)）。残る確認：記事ID由来のrefエンコード・長さ制限・衝突・改名時対応・再開と下書きの世代識別、基点SHA、保存最大待機時間、認証切れ・再試行、3-way mergeと競合UI、一覧と本文のポーリング共通化・間隔・API消費量・古い応答と入力中の反映制御、公開・削除・再作成時のリビジョン無効化 | O-07,12 |
| V-04 | 公開・参照 | 既存main下書き、日付規則・固定ページ、公開前検証、リダイレクト（新規slugの許容文字はADR-052で解消）、参照解析・複数ファイル更新・同時公開、削除影響・復元、公開確定前の並行編集検出、履歴ref保持と安全なブランチ削除、デプロイ状態取得と再試行 | O-07,08,14,18,19 |
| V-05 | R2 | 実R2・キー衝突・固定ページ識別子、認証配信・キャッシュ、公開コピーの再試行・残留コピー、複数記事から共有される未公開画像の下書き整理、アップロード制限・キャンセルと未完了データ、R2条件付き書き込みによる冪等キーの永続化・並行制御・保持期限・部分失敗復旧 | O-04,05,19 |
| V-06 | メディア変換 | 画像のサイズ増加時処理・メタデータ・透過/アニメーション・例外、動画コーデック・入力形式・端末負荷・失敗、設定許容値・変換単位の上書き要否 | O-06 |
| V-07 | 共通パッケージ・プレビュー | （Phase 1ローカル解決済み：`@suzuuuuu09/portfolio-core` / `Apache-2.0`、7 exports `/schema` `/assets` `/publication` `/markdown` `/browser` `/styles` `/node`、2段階スキーマ＋固定ページ分離、JST遷移計算、`/publication` の CJS 互換、ブラウザ/Workers向け subpath からの Node/OGP・domino・`satteri` WASM 依存排除（Node専用 OGP/oEmbed 依存は `/node` のみに維持）、非fetch/非script安全プレビュー、純粋CSS単一正本化、`pnpm pack`/回帰試験/Vite+ブラウザバンドル・Workers向けバンドル静的検査とローカル `workerd`（Miniflare、`nodejs_compat` なし）上の `fetch()` スモーク検証。ADR-049）。残る確認：npm Registry本公開のタイミング承認、Playwright実Chromiumを含むCI環境でのAstro全ビルド確認、Cloudflare 上へのデプロイ環境での Workers 向け実行検証、`apps/cms` エディター組み込み時のMermaid・シンタックスハイライト描画および端末負荷検証 | O-03,09 |
| V-08 | エディター・UI | （Phase 2 PoC解決済み：Atomic Editor採用、原文保持は自作サンプルと実記事38件で合格、Android Chrome + Gboardで致命的問題なし。CRLF原文はLFへ正規化される（ADR-050で非対応として記録）。FrontmatterはYAML原文を正本とし、フォーム編集・下書き検証を実装（ADR-053）。エディター配色とCMSテーマの連動はPhase 2で実装済み）。残る確認（Android実機、手順と結果は[チェックリスト](research/phase2-device-checklist.md)）：IME変換中のShift+Enter、キーボード直上ツールバーの位置（`interactive-widget=resizes-content`）とボタン操作でキーボードが閉じないこと、Frontmatterシート・記事一覧ドロワーの操作（Esc・背景タップ・フォーカス・高さ・スクロール）、タブ・アウトラインからの移動、テーマ切り替え時の表示、原文保持・画面遷移・アクセシビリティ、計数・テンプレート条件 | O-02,12,17,18,19 |
| V-09 | 校正・整形・リンク | 最新安定版互換性・重複ルール・allowlist・辞書・バンドル・負荷、設定変更範囲、保存時整形・差分・Undo、URL取得安全性・失敗 | O-10,16,19 |
| V-10 | 履歴・設定 | 履歴用Git refの命名・ライフサイクル識別・改名/削除/再作成・一覧取得・容量監視・復元とSquash/ブランチ削除の整合（Phase 3前）、設定保存先・競合処理・検証 | O-06,19 |
| V-11 | CLI | （Phase 0解決済み：Void→Hono RPC統合、クエリ/ボディによる相対パス記事ID受け渡しとパストラバーサル検証、APIバージョンヘッダー検査、Web/CLI権限分離とモックAPIでの検証）。残る確認：実環境での認証PoC（実Access `aud`分離・`cloudflared`非対話動作・接続先分離）、実GitHubバックエンド上のリビジョン原子的確認、記事CRUD/画像APIの残余契約、Bun.Image/textlintと共有設定の互換性、種別別の下書き・公開スキーマと更新後全体検証、同一スナップショット取得・main明示取得・変更なし保存、保存時整形、プロンプトインジェクション耐性、非公開配布・Skill配置と同一バージョン更新、一時領域の権限・未保存変更復旧、実行内トークン再利用、macOS/WSL・起動速度・AI操作性の検証 | ADR-047 |

実装は [実装計画](implementation-plan.md) に従う。費用・公開範囲・認証・不可逆な変更は該当機能の実施前に確認する。PWAは初期実装後、完全オフライン・画像切り抜きは未決定。重要な設計変更は新ADRに記録する。
