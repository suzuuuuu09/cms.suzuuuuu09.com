# ADR-044: 文章校正・Markdown整形・リンクタイトル

## Status

Accepted

## Date

2026-11-27

## Context

Obsidianの文章校正、CJKスペース整形、URLタイトル取得を継承する。校正と整形は別機能。

## Decision

### textlint

ブラウザWeb Workerで入力停止1秒後に実行しCodeMirrorに警告表示。自動修正や公開阻止はしない。校正目的で本文をサーバーに送らず、文書バージョンと結果を対応させ、失敗しても編集・保存を継続する。導入時の最新安定版を優先し旧版固定を強制しない。通常のバージョン範囲とpnpm-lock.yamlを使い、稼働中に未検証の最新版を動的取得しない。設定画面でバンドル済み対応ルール・オプションを変更できるが任意コードは実行しない。

既存JSON（ZIP同梱設定と一致）を初期値とする（2026-12-21に [ADR-106](106-spacing-and-spelling-rules.md) で2つのルールを追加した。現行の値は `packages/api-contract/src/textlint/textlintrc.json`）。インストール済みだが無効の `@textlint-ja/textlint-rule-preset-ai-writing` は自動追加・有効化しない。全推移的パッケージを直接依存にしない。

```json
{
  "rules": {
    "preset-ja-technical-writing": {
      "no-exclamation-question-mark": false,
      "ja-no-weak-phrase": false,
      "max-kanji-continuous-len": {
        "max": 8
      },
      "ja-no-successive-word": {
        "allow": [
          "〜",
          "～",
          "？",
          "！",
          "?",
          "!",
          "。",
          "、"
        ]
      }
    },
    "preset-japanese": {
      "ja-no-mixed-period": true
    },
    "ja-no-abusage": true,
    "preset-ai-words-ja": true
  },
  "filters": {
    "allowlist": {
      "allow": [
        "/\\[\\[.*\\]\\]/u"
      ]
    }
  }
}
```

### Markdown整形

保存時にCJK文字と英数字間のスペース挿入のみ実行する（2026-12-21に [ADR-075](075-cjk-spacing-on-manual-save.md) の追記でゼロ幅スペースの削除を加えた）。CLIの本文保存にも同じルールを適用する（[ADR-047](047-cli-design.md)）。ファイル切り替え時は実行しない。YAML整形・その他汎用ルールは無効。差分確認を提供。既存Obsidian Linter 1.35.0設定：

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

### リンクタイトル

公開HTTP(S) URL貼り付け・ドロップでタイトルを取得しMarkdownリンク化。通常貼り付けによる回避と失敗時の元URL保持を提供。Auto Link Title 1.5.5はdata.jsonがなく同梱コード初期値を参照：enhanceDefaultPaste=true、enhanceDropEvents=true、shouldPreserveSelectionAsTitle=false、maximumTitleLength=0（無制限）、websiteBlacklist=""、useNewScraper=false。既存URLのタイトル取得手動コマンドも存在。外部有料APIは導入しない。

## Alternatives Considered

Workers/GitHub Actionsによる校正はCPU・リアルタイム性の問題がある。textlintのみでは整形・タイトル取得を代替できず、汎用整形追加は未合意の本文変更を生む。

## Consequences

最新安定版・設定キー・ルール互換性、Node依存、辞書・ブラウザバンドル生成、重複指摘、allowlistの貪欲一致、容量・端末負荷・ライセンスを検証する。互換性のため旧版制約が必要なら理由を記録。自動保存と整形の整合、IME・コード・リンク・特殊記法・未知Frontmatter・Undo・カーソル維持を検証する。タイトル取得はSSRF・リダイレクト・プライベートアドレス・サイズ/時間制限を含め検証する。実設定がないAuto Link Titleは初期値に基づく。

## 統合元

[ADR-025](025-browser-textlint.md)、[ADR-033](033-formatting-and-link-title.md)、[ADR-036](036-cms-usability-and-recovery.md)。旧ADRは判断履歴として保持する。
