# ADR-025: Web Workerでのtextlint実行

## Status

Accepted

## Date

2026-11-27

## Context

Obsidianで利用しているtextlintによる文章校正をCMSでも利用したい。編集操作への影響とWorkersのCPU使用量を抑え、追加固定費0円（ADR-010）を維持する。

## Decision

ブラウザのWeb Workerでtextlintを実行する。入力停止から1秒後に校正を開始し、CodeMirror上に警告を表示する。自動修正は行わず、警告を公開の阻止条件にしない。既存Obsidianのtextlint設定・ルールを確認して引き継ぐ方針とする。

## Alternatives Considered

- Cloudflare Workers：実行環境を統一できるが、CPU時間制限とリクエスト増加が問題になり得る。
- GitHub Actions：保存後の検査には使えるが、入力中のリアルタイム校正に不向き。

## Consequences

- 校正処理をメインスレッドから分離し、サーバーへの本文送信を校正目的では行わない。
- 古い校正結果で新しい編集状態を上書きしないよう、文書バージョンと結果を対応付ける。
- 既存ルールのNode依存、辞書等の読み込み、バンドル容量、モバイルでの処理時間とメモリ消費、依存ライセンスを検証する。
- ブラウザ非対応ルールや初期化失敗時の扱いは別途決める。校正失敗によって編集・保存を阻止しない。
- 既存設定の取得、ルールの移植、実装・実機試験は未実施。

## 追記：既存パッケージと導入方針（2026-11-27）

利用者提供の既存パッケージ一覧から、移行対象の校正プリセット・ルール・フィルターを以下のように整理する。

- `@textlint-ja/textlint-rule-preset-ai-writing`
- `textlint-rule-preset-ai-words-ja`
- `textlint-rule-preset-ja-technical-writing`
- `textlint-rule-preset-japanese`
- `textlint-rule-ja-no-abusage`
- `textlint-filter-rule-allowlist`

既存環境にはtextlint本体、kernel、Markdown/textプラグイン、config-partial-parser、module-interop、runtime-helper、script-compiler、text-to-ast、types、utilsも含まれていた。すべてを直接依存にする必要はない。必要なパッケージのみを導入し、公式のブラウザ向けバンドル生成手段（script-compiler等）と現行の推奨構成を検証する。重複ルールや相反するオプションは確認して整理する。

利用者の指示により、既存環境のtextlint 15.5.2や各ルールの旧バージョンには固定しない。導入時の最新安定版を優先し、互換性・無料利用条件・ライセンスを確認する。依存に固定バージョンを強制せず、通常のバージョン範囲とpnpm-lock.yamlによる再現可能なビルドを基本とする。互換性のために旧版への制約が必要な場合は理由を記録する。稼働中に未検証の最新版を動的に取得する方式にはしない。

公式情報では2026-11-15にtextlint v16が公開され、Node.js 22.12以降が必要になった。2026-11-23にはv16.1.2とkuromojin 3.1.0等を用いた日本語校正の高速化が報告されている。導入時に改めて最新版・実行要件・ブラウザ互換性を確認する。

- [textlint v16](https://textlint.org/blog/2026/11/15/textlint-16/)
- [Performance improvements in textlint and its rules](https://textlint.org/blog/2026/11/23/textlint-performance/)

パッケージ一覧のみでは実際に有効なルール、個別オプション、allowlistの内容は確定できない。既存の設定ファイルを確認してから互換性を検証する。実装・依存追加・バンドル試験は未実施。
