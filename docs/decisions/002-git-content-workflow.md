# ADR-002: GitHubを正本にする記事単位の編集・公開

## Status

Superseded by [ADR-39](039-draft-sync-and-conflicts.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

既存の `portfolio-content` の `main` へのpushがデプロイを要求する。下書きを複数端末で継続編集し、完成した記事だけを公開したい。

## Decision

下書きを含むMarkdownの正本はGitHubとする。記事単位のブランチを作り、ブラウザ内とGitHubへ自動保存する。公開時に `main` へ反映する。端末間競合は3-way mergeを試み、解消不能時は手動解決する。

## Alternatives Considered

main直接コミットは不要なデプロイを招く。共通draftブランチは複数記事の独立公開が複雑になる。DB下書きは正本の二重管理を増やす。最終保存優先は変更消失を招く。

## Consequences

Git操作をUIから隠せる。一方、SHA管理、保存頻度、競合処理、公開失敗・再試行の設計が必要。既存の isPublish 判定は保持する。
