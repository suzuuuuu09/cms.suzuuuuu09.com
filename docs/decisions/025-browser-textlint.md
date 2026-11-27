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
