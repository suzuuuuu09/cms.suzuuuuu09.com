# ADR-045: 変更履歴・復元・端末間設定同期

## Status

Accepted（履歴を専用のGit refで保持することは [ADR-124](124-drafts-in-d1.md) で置き換えた。2027-01-02 に本番を切り替え済み）

## Date

2026-11-27

## Context

端末間の設定共有と誤操作・通信障害からの復元が必要。Squash公開と下書きブランチ削除により下書き履歴の永続保持は保証されない。

## Decision

CMSで記事の変更履歴・差分閲覧・復元を提供する。復元は下書きに適用し、明示公開までmainを変更しない。PC・スマホ間のCMS設定を認証境界内で同期する。変換設定は[ADR-041](041-media-storage-and-conversion.md)、textlint設定は[ADR-044](044-lint-and-link-title.md)、テーマは[ADR-043](043-editor-and-responsive-ui.md)に従う。一般設定に資格情報を含めない。

下書きの編集履歴はライフサイクル単位で専用Git refを作成し、最終コミットとその祖先を保持する。公開・削除に伴い下書きブランチを消す前に履歴用refを確保する。既存の履歴用refを上書きせず、保持期間は無期限とする。記事を削除しても履歴は保持し、通常の記事一覧には表示せず、Web UIの履歴画面から復元できるようにする。復元は既存記事との衝突を確認し、下書きに適用する。記事の削除はGit履歴からの完全消去を意味しない。リポジトリ容量とref数を監視する。

履歴にはAPI側で認証された変更元（Web UI・CLI）を記録する。エージェント名は記録しない。CLIによる変更も通常の履歴・差分・復元で扱い、復元時はリビジョンを検証する（[ADR-047](047-cli-design.md)）。

履歴用 ref の命名、ライフサイクルの識別、記事改名時の履歴の扱いは [ADR-055](055-draft-and-history-refs.md) で決定した。

## Alternatives Considered

GitHub画面のみの履歴確認は復元に不便。端末ローカルのみの設定は端末間で不一致を生む。

## Consequences

履歴用refの命名・ライフサイクル識別・記事改名/削除/再作成時の対応、履歴一覧の取得効率、ref保持と下書き削除の原子性、復元時の競合・参照アセットの利用可能性をPhase 3前に検証・設計し、[ADR-039](039-draft-sync-and-conflicts.md)・[ADR-040](040-publication-and-references.md)と整合させる。設定の保存先・同期する範囲・競合処理は[ADR-066](066-settings-storage.md)で決定した。費用方針は[ADR-037](037-platform-and-scope.md)に従う。

## 統合元

[ADR-036](036-cms-usability-and-recovery.md)。旧ADRは判断履歴として保持する。
