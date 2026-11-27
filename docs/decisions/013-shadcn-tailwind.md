# ADR-013: shadcn/ui + Tailwind CSSの採用

## Status

Superseded by [ADR-43](043-editor-and-responsive-ui.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

Reactベースの個人専用CMSに、記事一覧、フォーム、サイドバー、ダイアログ等の管理画面を構築する。PC・スマートフォンで使いやすく、追加固定費0円（ADR-010）を満たす必要がある。

## Decision

UIコンポーネントにshadcn/ui、スタイルにTailwind CSSを採用する。必要なコンポーネントのみ導入し、有料テンプレートは使用しない。CodeMirrorの編集機能および公開前プレビューのスタイルは管理画面のUIとは分けて扱う。

## Alternatives Considered

- Mantine、HeroUI：豊富なコンポーネントを提供するが、今回の管理画面ではshadcn/uiによるソース管理とカスタマイズ性を優先する。
- Base UI、React Aria：柔軟なアクセシブルな基盤だが、スタイルや管理画面の部品を組み立てる負担が増える。

## Consequences

- コンポーネントをプロジェクト内で管理し、必要に応じて修正できる一方、上流の変更への追従も自ら行う。
- shadcn/uiとTailwind CSSのOSS部分を使用する。追加するコンポーネント・依存関係のライセンスを個別に確認する。
- Void・Vite+とのビルド互換性、レスポンシブ表示、日本語入力、キーボード操作、アクセシビリティを実装時に検証する。
- コンポーネントの基盤、テーマ、画面レイアウトは未決定。依存の追加・実装は未実施。

## References

- [shadcn/ui](https://ui.shadcn.com/)
- [Tailwind CSS](https://tailwindcss.com/)
