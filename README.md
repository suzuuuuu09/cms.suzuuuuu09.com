# cms.suzuuuuu09.com

個人ポートフォリオ `suzuuuuu09.com` のブログ・作品・固定ページを、PCとスマートフォンから編集・公開する自分専用CMS。外部コーディングエージェントからの編集にはCLIを提供する。Obsidianからの移行を目的とし、既存のMarkdown資産と公開経路を維持する。

## リポジトリとドメイン

- リポジトリ：`suzuuuuu09/cms.suzuuuuu09.com`（Private）
- CMS用ドメイン：`cms.suzuuuuu09.com`（予定）

## 開発状況

主要な設計判断は現行ADR-037〜045・047に記録済み（旧ADRは履歴）。段階的な実装に着手できる状態だが、アプリケーション、依存関係、実行コマンドはまだ存在しない。実装開始後にセットアップと検証コマンドを追記する。パッケージ管理にはpnpmを使用する。

## ドキュメント

- [要件](docs/requirements.md)：利用者・機能・対象外
- [アーキテクチャ](docs/architecture.md)：責務分担と公開フロー
- [既存実装との互換性](docs/compatibility.md)：確認したコードと制約
- [未決定事項](docs/open-questions.md)：保留事項と実装時の検証項目
- [実装計画](docs/implementation-plan.md)：推奨する実装順序と検証条件
- [ADR一覧](docs/decisions/README.md)：設計判断の理由と履歴
- [AGENTS.md](AGENTS.md)：開発時のルール

## 関連リポジトリ

- [suzuuuuu09.com](https://github.com/suzuuuuu09/suzuuuuu09.com)：公開サイト・共通パッケージの管理元
- `portfolio-content`：非公開コンテンツの正本

## 開発への参加

実装前に要件と未決定事項を確認し、重要な設計変更はADRに記録する。実装変更と関連ドキュメントの更新は同じ変更に含める。
