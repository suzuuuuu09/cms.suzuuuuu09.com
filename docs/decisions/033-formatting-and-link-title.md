# ADR-033: Markdown整形とリンクタイトル取得の継承

## Status

Superseded by [ADR-44](044-lint-and-link-title.md)

2026-11-27：文書統合。以下は当時の判断履歴。現行仕様は統合先を参照する。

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

## 追記：既存設定の確認（2026-11-27）

利用者提供の `.obsidian.zip` を確認した。ZIP自体や認証情報はリポジトリに保存しない。

### Obsidian Linter 1.35.0

有効なルールは `space-between-chinese-japanese-or-korean-and-english-or-numbers` のみ。その他のルール（YAML整形を含む）は無効。以下の設定を移行基準とする。

```json
{
  "ruleConfigs": {
    "space-between-chinese-japanese-or-korean-and-english-or-numbers": {
      "enabled": true,
      "english-symbols-punctuation-before": "-+;:'\"°%$)]",
      "english-symbols-punctuation-after": "-+'\"([¥$"
    }
  },
  "lintOnSave": true,
  "lintOnFileChange": false,
  "displayChanged": true,
  "enableDiffPreviewView": true,
  "foldersToIgnore": [],
  "filesToIgnore": [],
  "lintCommands": [],
  "customRegexes": []
}
```

自動保存との整合を検証し、IME変換中・コード・リンク等を破壊しないこと、カーソルとundoを保持すること、差分確認を提供することを実装条件とする。別の汎用整形ルールは勝手に追加しない。

### Auto Link Title 1.5.5

ZIP内にdata.jsonはなく、同梱main.jsのDEFAULT_SETTINGSと登録されたコマンドを確認した。初期値は `enhanceDefaultPaste: true`、`enhanceDropEvents: true`、`shouldPreserveSelectionAsTitle: false`、`maximumTitleLength: 0`（無制限）、`websiteBlacklist: ""`、`useNewScraper: false`。通常貼り付け（取得なし）、既存URLにタイトルを付ける手動コマンドも存在する。CMSでは公開HTTP(S) URLを対象に、貼り付け・ドロップ時の取得、通常貼り付けによる回避、失敗時の元URL保持を基準とする。外部有料APIは導入しない。具体的な取得方法はSSRF対策と併せて検証する。実際の実行・互換性試験は未実施。
