# ADR-003: Markdownライブプレビューと公開前プレビューの分離

## Status

Superseded by [ADR-43](043-editor-and-responsive-ui.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

既存記事にはWikiLink、Mermaid、KaTeX、独自キャプション等がある。スマートフォンでも書きやすく、既存の記法を破壊しない編集方式が必要。

## Decision

基本記法をObsidian風のライブプレビューで編集する。特殊記法はソースを保持し、公開前プレビューで描画する。FrontmatterはフォームとYAML直接編集に対応。公開前プレビューは現行サイトと同じ見た目を目標にする。

## Alternatives Considered

ソースのみはスマートフォンで扱いにくい。ブロック編集は独自Markdownとの往復変換で情報が失われるリスクがある。全記法のリアルタイム描画は負荷と実装量が大きい。

## Consequences

Markdownを正本として保持できる。エディター内描画と最終描画は異なり得る。既存パイプラインの共有方法とNode依存の処理は未決定。
