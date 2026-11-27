# ADR-033: Markdown整形とリンクタイトル取得の継承

## Status

Accepted

## Date

2026-11-27

## Context

既存Obsidianのプラグイン一覧にobsidian-linterとobsidian-auto-link-titleが存在し、利用者が両方を日常的に使っていると確認した。完全移行に必要なため、従来のMarkdown自動整形を対象外とする方針をこの範囲で変更する。

## Decision

Obsidian Linter相当のMarkdown整形とAuto Link Title相当のURLからのタイトル取得・Markdownリンク生成をCMSの機能要件に追加する。既存設定・操作を確認して引き継ぐ。textlintは従来通り警告のみとし、自動修正を行わない（ADR-025）。整形を実行するタイミングやリンク生成のトリガー、実装ライブラリは既存設定の確認後に決定する。

## Alternatives Considered

- textlintのみで代替：文章校正とMarkdown整形・リンク生成は目的が異なる。
- 両機能を省略：既存の編集習慣を維持できない。

## Consequences

- Markdown整形はWikiLink、特殊記法、コードブロック、未知のFrontmatterを破壊しないことをテストする。保存や公開の際に未合意の整形を自動実行しない。
- リンクタイトル取得は任意URLへのサーバー側アクセスを伴い得るため、SSRF、リダイレクト、プライベートアドレス、サイズ制限、タイムアウト、取得失敗時の原文保持を検証する。
- プラグイン設定・具体的な実行条件は未確認。実装・試験は未実施。
