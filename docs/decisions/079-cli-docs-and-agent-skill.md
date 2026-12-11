# ADR-079: CLIの同梱ドキュメントと共通Agent Skill

## Status

Accepted

> 注記：ドキュメントとSkillを「日本語で」書く点と、`cms docs list` の形状 `{topic, title}` の点は、[ADR-091](091-cli-docs-english-and-discovery.md) が置き換える。それ以外は本ADRが現行である。

## Date

2026-12-10

## Context

[ADR-047](047-cli-design.md)は、CLIにMarkdownドキュメントを同梱し、`--help` には引数・オプションとドキュメントへの導線だけを示して詳細は `cms docs` に集約すること、共通のAgent Skillを1つ提供することを決めた。ヘルプ・同梱ドキュメントの表示はネットワークも認証も不要とされた。

[ADR-064](064-cli-minimum.md)はCLIを依存ごと1つのファイルにまとめ、macOS・WSLへの配布をPhase 4でAgent Skillと一緒に決めるとした。単一ファイル配布では、ドキュメントファイルを実行時に別に参照する前提が成り立たない。

現行のCLIには `cms docs` コマンドもAgent Skillもなく、詳細は各コマンドの `--help` の範囲だけだった。エージェントが詳細な仕様を読むには、CMSリポジトリのコードやADRを読む必要があった。

利用者のskillディレクトリはdotfilesとNixで管理されているため、CLIがグローバルなskillディレクトリへ自動配置すると、その管理と衝突するおそれがある。

## Decision

### 同梱ドキュメント

- `cms docs list` と `cms docs show <topic>` を追加する。ネットワーク・認証・接続先の検証は一切行わない。
- `list` は `{topic, title}` の配列、`show` は `{topic, title, body}` を返し、どちらも `--json` に対応する。未知・不足のtopicは使い方の誤り（終了コード2）とし、利用可能なtopicを示す。
- topicは `authentication`、`article`、`image`、`error-handling`、`agent-safety` の5つとし、日本語で、実装済みの事実だけを書く。未実装の機能はドキュメントに書かない。
- ドキュメントの正本は `packages/cli/docs/<topic>.md` のMarkdownとする。
- `vp pack` は `?raw` インポートに対応しなかったため、`packages/cli/scripts/generate-docs.mjs` がMarkdownから `packages/cli/src/docs.ts`（文字列をexportするTSモジュール）を生成し、ビルド時に単一ファイル `dist/main.mjs` へ埋め込む。生成モジュールはリポジトリに含め、ビルドなしでテストを実行できるようにする。生成漏れは、生成された本文とMarkdownファイルの一致を確かめるテストで検出する。実行時にファイルは読まない。
- 総合ヘルプに `cms docs list` / `cms docs show <topic>` を載せ、各コマンドのヘルプの末尾から「詳細: cms docs show <topic>」で関連するtopicへ導線を付けた。ヘルプに長い説明は重複して書かない。

### Agent Skill

- 共通のAgent Skillを1つ、`packages/cli/skill/cms/SKILL.md` に置く（frontmatterは `name: cms` と、いつ使うかが分かる `description`）。
- 内容は、用途、起動方法（`cms` コマンド）、`--json` の使用、`cms docs list` / `cms docs show` でのドキュメント探索、安全上の制約だけとする。詳細仕様は書かず、`cms docs` へ誘導する。
- CLIからグローバルなskillディレクトリへは配置しない。リポジトリ内のパスをREADMEに示し、配置は利用者が行う（利用者のskillディレクトリはdotfilesとNixで管理されているため）。

### ドキュメントとSkillの版の一致

Skillは詳細な仕様を持たず、詳細は常にバイナリに同梱された `cms docs` から読む。CLIを更新すれば詳細も同時に更新されるため、Skillと本文が食い違う経路は残らない。これにより、CLI本体・同梱ドキュメント・Agent Skillを同一バージョンとして管理するというADR-047の決定を満たす。あわせて、新規依存は導入しない。

## Alternatives Considered

- **グローバルなskillディレクトリへの自動配置**：利用者のskillディレクトリはdotfilesとNixで管理されており、CLIが書き込むと管理と衝突する。配置は利用者に委ねる。
- **Skillに詳細仕様を書く**：CLIの更新と二重管理になり、版の不一致が起きやすい。詳細は `cms docs` に一本化する。
- **実行時にドキュメントファイルを読む**：ADR-064の単一ファイル配布（`~/.local/bin/cms`）が崩れ、配置場所への依存が生まれる。ビルド時に埋め込む。
- **MCPで提供する**：ADR-047で、コンテキスト消費・契約・実装コストを理由に採用しなかった。今回は同梱ドキュメントとSkillに限る。

## Consequences

- 利用者とエージェントは、導入済みの `cms` バイナリだけで、任意の作業ディレクトリから詳細仕様を読める。ヘルプは短く保てる。
- 単一ファイルにはドキュメント本文も埋め込まれるため、配布ファイルがその分大きくなる。Markdownを編集したら生成モジュールを再生成する必要があり、生成漏れはテストで止まる。
- Skillの配置は利用者の作業になる。READMEにパスを示すだけとする。
- 実際のAIエージェントにSkillとCLIドキュメントだけを与えて操作させる検証は、ローカルのモック環境で行った（リポジトリを読まなかったことは禁止ルールと被験者の申告で担保した範囲である）。検証結果は[調査](../research/cli-agent-verification.md)を参照。
- macOS・WSLでの動作確認は、まだ行っていない。
