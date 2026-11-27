# ADR-034: その他のObsidian編集支援の移行範囲

## Status

Superseded by [ADR-43](043-editor-and-responsive-ui.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

## Date

2026-11-27

## Context

既存Obsidianの設定から、文字数表示、絵文字補完、テンプレート、編集日時の自動更新、公開操作の支援機能を確認した。利用者は絵文字補完とmodifiedDateの自動更新は不要と指定した。

## Decision

- Better Word Count相当の文字数・単語数表示を提供する。
- 新規ブログ・作品には既存のblog/productテンプレートを適用する。旧awardテンプレートは対象外とする。
- QuickAddの公開・更新操作は既存のCMS公開機能で代替する。
- Emoji Shortcodes相当の補完・即時置換と、modifiedDateの自動更新は実装しない。
- 既存の絵文字、modifiedDate、その他の未知のFrontmatterは保持する。publishDateとupdateDateの処理はADR-029に従う。

## Alternatives Considered

- 全プラグインを再現する：不要な機能まで実装するため採用しない。
- テンプレートや文字数表示も省略する：既存の編集習慣を維持するため採用しない。

## Consequences

- 文字数・単語数の計数方法、テンプレート適用条件は実装時に確認する。
- 絵文字専用補完を実装しないが、通常のUnicode絵文字の入力・表示は妨げない。
- 既存記事のmodifiedDateを削除したり、自動で変更したりしない。
- 実装・試験は未実施。
