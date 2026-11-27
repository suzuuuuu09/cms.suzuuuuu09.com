# ADR-007: CMSの独立Privateリポジトリ

## Status

Superseded by [ADR-37](037-platform-and-scope.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

個人専用CMSを公開ポートフォリオから分離する。既存サービスのリポジトリ名はドメイン名に対応している。

## Decision

CMSのリポジトリ名を `suzuuuuu09/cms.suzuuuuu09.com` とし、Privateで管理する。CMS用の独立ドメインは `cms.suzuuuuu09.com` を予定する。

## Alternatives Considered

- `portfolio-cms`：用途は明確だが既存サービスの命名規則と異なる。
- Publicリポジトリ：公開を必要とする要件がないため採用しない。共通パッケージの公開方針とは別の判断とする。

## Consequences

- CMSのコードと設計文書は非公開で管理する。
- DNS設定、ホスティング、Access設定は別途実施する。Privateリポジトリだけでは実行中のCMSを保護できない。

## 実施状況

2026-11-27：作成されたPrivateリポジトリの実名は `suzuuuuu09/cms.suzuuuu09.com`（正式名称より u が1文字少ない）だった。ドキュメントはこのリポジトリに登録する。正式名称への変更は未実施で、予定ドメインは変更しない。

2026-11-27：正式名称 `suzuuuuu09/cms.suzuuuuu09.com` への変更とPrivate設定をGitHub APIで確認した。上記の名称差異は解消済み。
