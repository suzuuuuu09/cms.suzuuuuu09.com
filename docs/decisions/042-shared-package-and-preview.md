# ADR-042: 共通パッケージ・公開前プレビュー

## Status

Accepted

## Date

2026-11-27

## Context

既存AstroのMarkdown変換・URL解決・スキーマ・公開チェック・CSSを再利用し、Node依存とブラウザ依存を分離する。

## Decision

共通処理は既存ポートフォリオ側で管理し、npm Registryの公開パッケージとして配布する。CMSはpnpmでバージョンを固定して利用する（textlintの旧版固定をしない方針とは対象が異なる）。仮名 `@suzuuuuu09/portfolio-core`（取得可否未確認）。単一パッケージをsubpath exportsに分ける。

| export | 責務 |
| --- | --- |
| /schema | Frontmatterスキーマ・検証 |
| /markdown | Markdown共有変換 |
| /assets | アセット参照・URL解決 |
| /publication | 公開前検証・公開規則 |
| /browser | ブラウザ互換プレビュー |
| /styles | 記事表示CSS |

必要なコード・スタイルのみ公開し、非公開記事・下書き・秘密設定・資格情報は含めない。CMSやportfolio-content自体の公開は許可しない。公開前プレビューはブラウザで共通処理とCSSを使い、ライブプレビューとは区別する。Node固有の処理を分離し代替を検討する。下書きを外部描画サービスや公開ビルドへ送信しない。

補足（2026-12-02）：確定したパッケージ名 `@suzuuuuu09/portfolio-core`、`Apache-2.0` ライセンス、および `/node` を加えた 7 exports 分割の最新仕様は本 ADR を拡張・更新した [ADR-049](049-phase1-portfolio-core-design.md) を参照。

## Alternatives Considered

コードコピーは仕様乖離、全体Git依存・モノレポ・専用リポジトリは依存や管理増。非公開GitHub Packagesは認証・利用量管理が必要。複数パッケージはリリース負担、単一exportは環境固有依存混入リスク。Workers描画や記事ごとのAstroビルドはCPU・Node制約、下書き保護、ビルド負担がある。

## Consequences

API・exports・CSS配布・依存分割・ライセンス・公開権限・名前・リリース方法を検証する。公開後の完全回収は保証しない。subpath分割だけでNode依存を排除できるとは限らない。Mermaid・Expressive Code・独自記法の表示差異、HTML・埋め込みURLの安全性、端末負荷、既存記事の回帰試験を実施する。完全な表示一致は保証しない。npm公開は別途承認を要する。

## 統合元

[ADR-005](005-shared-package.md)、[ADR-014](014-browser-preview.md)、[ADR-023](023-public-shared-package.md)、[ADR-024](024-shared-package-exports.md)。旧ADRは判断履歴として保持する。
