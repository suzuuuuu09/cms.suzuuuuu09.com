# ADR-020: PRを経由しない記事公開

## Status

Superseded by [ADR-40](040-publication-and-references.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

本人専用CMSでは、記事単位の下書きブランチからmainへ反映する操作が公開に相当する（ADR-002）。公開前の検証はCMSで行い、既存のmainへのpushによるデプロイ経路を維持する。GitHub Appの権限は必要最小限とする（ADR-017）。

2026-11-27の確認ではportfolio-contentのmainはprotected=falseであり、マージコミットとsquash mergeは許可されていた。ただしRulesetの詳細は取得できていない。

## Decision

記事公開時はPull Requestを作成せず、CMSからmainへ直接反映する。公開前検証を通過し、最新のmainと対象下書きとの競合がないことを確認する。競合時は公開を中止し、解決後に再試行する。

公開コミットの構成（通常のマージかsquash相当か）、競合解決の詳細、公開後のブランチ削除条件は別途決定する。

## Alternatives Considered

- PR作成後の自動マージ：PR履歴を残せるが、本人専用CMSでは追加のAPI操作と権限が必要になる。
- PR作成後の手動マージ：GitHub上でレビューできるが、CMSだけで完結する公開操作ができなくなる。

## Consequences

- CMSから公開操作を完結できる。PRの作成・マージを目的とする追加権限は不要。
- 公開前検証、対象ファイルの限定、最新SHAの確認、競合時の中止・再試行をCMS側で担う。
- 他の記事への変更を巻き込まず、mainの並行更新を上書きしない。force pushは使用しない。
- ブランチ保護やRulesetを回避する設計にはしない。実際のGitHub App権限とリポジトリ設定で公開できることを検証する。
- mainへの反映成功とデプロイ成功を区別する。公開前後のR2処理はADR-016に従う。
- 実装・公開試験は未実施。
