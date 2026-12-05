# ADR-043: Markdown編集・レスポンシブUI・編集支援

## Status

Accepted

## Date

2026-11-27

## Context

Obsidian風の編集体験をPC・スマートフォンで維持し、既存Markdown原文を破壊しない。

## Decision

- CodeMirror 6（MIT）を基盤とし、Atomic Editor（MIT）をライブプレビュー第一候補として互換性検証後に採用。Markdown原文と装飾を分離する。基本記法はライブプレビュー、特殊記法はソースを保持し公開前プレビュー（[ADR-042](042-shared-package-and-preview.md)）で描画する。Frontmatterはフォーム・YAML直接編集に対応し未知項目を保持する。
- shadcn/ui + Tailwind CSS。必要なコンポーネントのみ導入し、管理UI・エディター・記事CSSを分離する。ライト・ダークモードを提供。
- PC：左ナビゲーション、中央エディター、右Frontmatterの3ペイン。左右折りたたみ可能。ナビはブログ・作品・固定ページ・アセット等。
- スマホ：本文全画面、左ナビドロワー、下部Frontmatterシート、キーボード直上Markdownツールバー、ヘッダー保存状態、右上公開/非公開化メニュー、全画面プレビュー切り替え。公開・非公開化は明示確認。切り替えで本文・カーソル・未保存変更を失わない。
- 文字数・単語数表示、blog/productテンプレート、Shift+Enterの半角スペース2つ＋改行、アウトライン、バックリンク、読みやすい本文幅、WikiLink・タグ補完を提供。QuickAddは公開機能で代替。リンク更新は[ADR-040](040-publication-and-references.md)。
- 絵文字専用補完・即時置換、modifiedDate自動更新、旧awardテンプレート、グラフビュー、Canvas、デイリーノートは対象外。既存絵文字・modifiedDate・未知Frontmatterを保持し、通常のUnicode絵文字入力を妨げない。PWAは後回し。

## Alternatives Considered

ソースのみはスマホで扱いづらく、ブロック編集（Milkdown/Tiptap/Lexical等）は独自記法の往復変換が必要。MonacoよりCodeMirrorを優先。Plannotator、Silkdown、codemirror-live-markdownは代替候補。全自作は負担大。Mantine/HeroUI・Base UI/React Ariaよりshadcnのソース管理を優先。PC単一ペイン・常時プレビュー、スマホ3ペイン・常時下部ナビは操作性や編集領域で不採用。Obsidian全機能再現は過剰。

## Consequences

Atomic Editorの採否基準と検証結果は[ADR-050](050-editor-poc-atomic-editor.md)に記録する。検証失敗時はCodeMirrorを維持し、代替拡張または最小限の独自拡張を検討してADRに記録する。日本語IME、Android/iOSキーボード（iOSは[ADR-050](050-editor-poc-atomic-editor.md)で対象外）・ビューポート・セーフエリア、Undo・選択・カーソル・貼り付け・ドロップ、未知記法の原文保持、アクセシビリティ、React/Void/Vite+互換性、配布・ライセンス、計数・テンプレート条件、補完・参照解析、画面遷移・幅・ツールバーを検証する。下書きを公開サイトに混入させない。

参考：[CodeMirror](https://codemirror.net/)、[Atomic Editor](https://github.com/kenforthewin/atomic-editor)、[shadcn/ui](https://ui.shadcn.com/)、[Tailwind CSS](https://tailwindcss.com/)。

## 統合元

[ADR-003](003-markdown-editing-preview.md)、[ADR-011](011-codemirror.md)、[ADR-012](012-atomic-editor.md)、[ADR-013](013-shadcn-tailwind.md)、[ADR-026](026-desktop-layout.md)、[ADR-027](027-mobile-layout.md)、[ADR-034](034-editor-migration-scope.md)、[ADR-035](035-additional-editor-features.md)、[ADR-036](036-cms-usability-and-recovery.md)。旧ADRは判断履歴として保持する。
