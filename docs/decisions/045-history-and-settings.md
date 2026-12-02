# ADR-045: 変更履歴・復元・端末間設定同期

## Status

Accepted

## Date

2026-11-27

## Context

端末間の設定共有と誤操作・通信障害からの復元が必要。Squash公開と下書きブランチ削除により下書き履歴の永続保持は保証されない。

## Decision

CMSで記事の変更履歴・差分閲覧・復元を提供する。復元は下書きに適用し、明示公開までmainを変更しない。PC・スマホ間のCMS設定を認証境界内で同期する。変換設定は[ADR-041](041-media-storage-and-conversion.md)、textlint設定は[ADR-044](044-lint-and-link-title.md)、テーマは[ADR-043](043-editor-and-responsive-ui.md)に従う。一般設定に資格情報を含めない。

履歴にはAPI側で認証された変更元（Web UI・CLI）を記録する。エージェント名は記録しない。CLIによる変更も通常の履歴・差分・復元で扱い、復元時はリビジョンを検証する（[ADR-047](047-cli-design.md)）。

## Alternatives Considered

GitHub画面のみの履歴確認は復元に不便。端末ローカルのみの設定は端末間で不一致を生む。

## Consequences

履歴の保持範囲・期間・保存先・復元方法をPhase 3前に設計し、[ADR-039](039-draft-sync-and-conflicts.md)・[ADR-040](040-publication-and-references.md)と整合させる。設定保存先・永続化・競合処理・検証・テーマ設定は未決定。費用方針は[ADR-037](037-platform-and-scope.md)に従う。

## 統合元

[ADR-036](036-cms-usability-and-recovery.md)。旧ADRは判断履歴として保持する。
