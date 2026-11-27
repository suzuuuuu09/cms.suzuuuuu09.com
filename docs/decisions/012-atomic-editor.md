# ADR-012: Atomic Editorをライブプレビュー拡張の第一候補に採用

## Status

Superseded by [ADR-43](043-editor-and-responsive-ui.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

CodeMirror 6を基盤に、Markdown原文を維持したObsidian風ライブプレビューを実装する（ADR-003、ADR-011）。WikiLinkを含む既存記法への対応と、追加費用・独自実装の削減を重視する。

## Decision

MITライセンスのAtomic Editorをライブプレビュー拡張の第一候補として採用する。必要な拡張を選択し、Markdownテキストを正本とする。Reactへの統合方法は実装前の検証で決める。採用判断は互換性検証の成功を条件とする。

## Alternatives Considered

- Plannotator Markdown Editor：原文保持や差分表示が魅力だが、既存WikiLinkとの互換性を優先してAtomic Editorを先に検証する。
- Silkdown、codemirror-live-markdown：CodeMirrorベースの代替候補として保持する。
- 自作：柔軟だがライブプレビュー全体を自作する開発負担が大きい。既存拡張で不足する部分だけの補完を優先する。

## Consequences

- WikiLink、画像、テーブル等の既存拡張の再利用を期待する。
- 日本語IME、スマートフォン操作、カーソル移動、Undo、貼り付け、ドラッグ＆ドロップ、未知の記法を含む原文保持を検証する。
- 既存サイト独自の記法と描画が一致する保証はない。公開前プレビューは別途設計する。
- npm配布状況、依存ライセンス、Void・React・Vite+とのビルド互換性を導入時に確認する。
- 検証に失敗した場合はCodeMirror 6の基盤を維持し、代替拡張または最小限の独自拡張へ切り替える。その判断は後続ADRに記録する。
- 実装・実機試験は未実施。

## References

- [Atomic Editor](https://github.com/kenforthewin/atomic-editor)
- [CodeMirror 6](https://codemirror.net/)
