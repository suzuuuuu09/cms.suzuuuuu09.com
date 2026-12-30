# ADR-091: CLIドキュメントの英語化と発見可能性

## Status

Accepted

> 注記：ヘルプを日本語のままにする点は、[ADR-120](120-cli-help-in-english.md) が置き換える。それ以外は本ADRが現行である。

## Date

2026-12-11

## Context

[ADR-079](079-cli-docs-and-agent-skill.md)では、同梱ドキュメントと共通Agent Skillを日本語で書き、`cms docs list` は `{topic, title}` の配列を返すと決めた。CLIのヘルプとエラーメッセージも日本語である。

エージェントがCLIの使い方を発見するには、ヘルプやエラーから `cms docs` へたどれることが重要であり、ドキュメントの言語もエージェントのトークン消費に影響する。日本語の本文は、同じ内容でも英語より多くのトークンを使うことがある。

## Decision

- 同梱ドキュメント（`packages/cli/docs/*.md`）と共通Agent Skill（`packages/cli/skill/cms/SKILL.md`）は英語で書く。理由は、エージェントが読むときのトークン効率を優先するためである。書く事実・コマンド・オプション・エラーコード・制約は変えず、内容の追加や削除はしない。ヘルプとエラーメッセージは日本語のままとし、ドキュメントがそれらを引用するときはCLIが出力する文字列をそのまま引用する。
- 各ドキュメントは先頭に `description:` だけを持つYAML frontmatterを持ち、エージェントがそのtopicをいつ読むべきかを示す英語1文を書く。生成スクリプトはfrontmatterを解析し、`description` がなければ失敗する。埋め込まれる本文はfrontmatterを除いたMarkdownとする。
- `cms docs list` は `{topic, title, description}` の配列を返し、人間向け出力は `topic<TAB>description` の行とする。`cms docs show` の形状 `{topic, title, body}` は変えない。
- `cms --version`（短形の `-V` も可）を追加する。バージョンは `packages/cli/package.json` の `version` をビルド時に読み込み、実行時にファイルを読まない。出力は `cms <version>` とドキュメントへの案内とし、`--json` では `{"data":{"version":"<version>"}}` の形で返す。`--help` と同じく、ネットワーク・認証・`CMS_API_URL` の確認は行わない。
- トップレベルのヘルプには、詳細とエージェント向けの説明が `cms docs list` にある旨を冒頭近くに示し、共通オプションに `--version` を載せる。使い方の誤りのヒント（`UsageError`）は `cms --help` と `cms docs list` の両方に言及する。

本ADRはADR-079の「日本語で書く」点と、`cms docs list` の形状 `{topic, title}` の点だけを置き換える。ADR-079のそれ以外の決定（詳細はバイナリ同梱の `cms docs` に集約し、Skillに詳細仕様を書かないこと、新規依存を導入しないことなど）は現行のままである。

## Alternatives Considered

- **ドキュメントを日本語のままにする**：人間の利用者には読みやすいが、エージェントのトークン消費が増える。ヘルプとエラーは日本語のままであり、利用者向けの入り口は日本語で残るため、本文の英語化で失われるものはない。
- **Skillに詳細仕様を書く**：ADR-079で却下した通り、CLIの更新と二重管理になり、版の不一致が起きやすい。今回は扱わない。
- **バージョンを実行時に `package.json` から読む**：ADR-064の単一ファイル配布では実行時にファイルが存在しない。ビルド時のJSONインポートで埋め込む。

## Consequences

- エージェントは `cms --version`、ヘルプ、エラーから同梱ドキュメントへたどり、本文を読まずに `cms docs list` の `description` から読むtopicを選べる。
- `cms docs list` のJSON形状が変わるため、旧形状を前提にした利用者は影響を受ける。形状はADR-079で決めたものであり、互換を保つための追加フィールドではなく置き換えとして扱う。
- ドキュメントの日本語版は残らない。ヘルプとエラーメッセージの日本語引用だけが本文に残る。
