# ADR-011: CodeMirror 6をMarkdown編集の基盤に採用

## Status

Superseded by [ADR-43](043-editor-and-responsive-ui.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

既存のMarkdown本文とObsidian独自記法を保持しながら、PC・スマートフォンでライブプレビュー編集を実現する（ADR-003）。編集画面で表現できない記法も破壊しないこと、追加固定費0円（ADR-010）を満たすことが必要である。

## Decision

Markdownエディターの基盤としてMITライセンスのCodeMirror 6を採用する。Markdownテキストを正本とし、表示上の装飾・ウィジェットを編集内容とは分離する。ライブプレビュー拡張は既存OSSの適用可能性を比較して別途選定する。

## Alternatives Considered

- Milkdown：Markdownを扱うWYSIWYGエディターだが、既存の独自記法の往復変換に追加検証が必要。
- Tiptap / Lexical：構造化された編集モデルの利点がある一方、既存Markdownを損なわない変換規則が必要。
- Monaco Editor：テキスト編集に適するが、スマートフォン対応とObsidian風のライブプレビューを重視するとCodeMirror 6を優先する。

## Consequences

- Markdownテキストを保持したまま表示を拡張できる。
- WikiLink、コールアウト等の既存記法の描画、選択範囲、カーソル移動、Undo、IME、貼り付け・ドロップ、モバイル操作は検証する。
- ライブプレビュー拡張、Reactとの統合方法、テーマ、ツールバーは未決定。CodeMirror 6単体でObsidian相当の表示が得られるわけではない。
- 依存追加や実装・実機試験は未実施。

## References

- [CodeMirror](https://codemirror.net/)
- [CodeMirror 6 reference](https://codemirror.net/docs/ref/)
