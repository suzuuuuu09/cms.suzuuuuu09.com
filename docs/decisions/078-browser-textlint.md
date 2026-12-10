# ADR-078: ブラウザでのtextlintの実行方式

## Status

Accepted

## Date

2026-12-10

## Context

[ADR-044](044-lint-and-link-title.md)は、textlintをブラウザのWeb Workerで入力停止1秒後に実行し、CodeMirrorに警告を表示すると決めた。自動修正・公開阻止はせず、本文をサーバーへ送らず、文書のバージョンと結果を対応させ、失敗しても編集・保存を続ける。設定は同ADRのJSONを初期値とし、同期する設定（`settings.textlint.rules`、[ADR-073](073-settings-schema-and-api.md)）で変えられる（R-11、R-27）。

既存ルールの多く（`ja-no-abusage`・`prh` を使うプリセットなど）は `fs`/`path` で辞書を読み、esbuildやViteでそのままバンドルすると失敗する。形態素解析（kuromoji）の辞書は約4.8MBある。textlint公式の `@textlint/script-compiler`（webpack）では、ADR-044の設定から読み込み可能なワーカー（約1.29MB、gzip約355KB）と辞書が作れることを手元で確かめた。

ADR-044の設定に含まれる `textlint-rule-preset-ai-words-ja@1.2.1` は、そのままではワーカーの読み込み時に `Cannot read properties of undefined (reading 'no-ai-words')` で落ちる。script-compiler 0.18.5 の生成コードはプリセットのdefault importを `.rules[...]` で直接読み、単体ルールのように `__esModule` のアンラップ（`@textlint/module-interop` と同じ処理）をしない。ai-wordsは `__esModule` つきのCommonJSで `exports.default = { rules }` と包んでいるため、`rules` が `undefined` になる。生成コードにアンラップを追加すると、ai-wordsを含む設定でワーカーが動くこと（約1.29MB、gzip約351KB、Node上で1回の校正に約0.5〜0.7秒）を確かめた。

## Decision

### ワーカーの生成

- `@textlint/script-compiler` でADR-044の設定からワーカー（`textlint-worker.js`）と辞書を生成する。生成物はリポジトリに入れず、Viteのプラグインがビルド時（`vp build`、`void deploy` の内部ビルドを含む）には毎回、開発サーバー起動時には生成物がないときだけ作り、静的アセット `/textlint/` として配信する。依存はpnpmの通常のバージョン範囲と `pnpm-lock.yaml` で固定し、実行時に取得しない（ADR-044）。
- `@textlint/script-compiler@0.18.5` には、pnpmの `patchedDependencies` で、プリセット内ルールを読む前に `__esModule` ならば `default` を取る修正を当てる。ADR-044の設定（ai-wordsを含む）はそのまま使う。上流で直ったら修正を外す。
- 静的アセットはWorkersの静的アセット（1ファイル25MiBまで）として配信し、Cloudflare Accessの保護下に置く。追加の固定費は発生しない。

### 実行

- エディターは入力停止1秒後に本文全体を `{command: "lint", id, text, ext: ".md"}` でワーカーへ送り、`lint:result` の `id` が最新の要求と一致するときだけ表示する。古い結果は捨てる。
- 表示は `@codemirror/lint` を使い、警告（severityは`warning`）として本文に下線とホバーの説明を出す。自動修正・クイックフィックスは出さない。
- `settings.textlint.rules` が空でないときは、ワーカーの `merge-config` で初期値に重ねる。バンドルにないルール名は無視され、任意のコードは実行しない。
- ワーカーの読み込みや実行に失敗したときは警告を出さないだけとし、編集・保存は止めない。
- script-compilerが生成コードから読む `@textlint/kernel`・`@textlint/textlint-plugin-text`・`@textlint/config-partial-parser`・`@textlint/module-interop` は、pnpmの厳格な解決で見つからないため直接の開発依存にする。ADR-044の「推移的パッケージを直接依存にしない」の例外とする。

### 範囲

- 今回は校正の表示までとし、設定画面でのルール変更（R-27）は後続のPRで扱う。

## Alternatives Considered

- **Viteのワーカーとして `@textlint/kernel` とルールを直接バンドルする**：辞書を `fs` で読むルールが動かず、ルールごとの差し替えが必要になる。
- **ai-wordsを外す、またはラッパーパッケージ経由でルール単体を指定する**：前者はADR-044の初期設定を変え、後者は自前のパッケージが増える。生成コードへのアンラップ追加のほうが小さい。
- **生成物をリポジトリに入れる**：約6MBの生成物が依存更新のたびに差分になり、`pnpm-lock.yaml` との一致を保証できない。
- **サーバー（Workers）で校正する**：本文をサーバーに送らないというADR-044に反し、CPU時間の制限もある。

## Consequences

- ビルドにwebpack（script-compilerの依存）が加わり、ビルド時間が延びる。
- 初回の校正は辞書の読み込み（約4.8MB）を含むため遅い。以降はブラウザのキャッシュとワーカーの再利用で短くなる。
- 実ブラウザ・スマホでの読み込み時間と端末負荷は、本番で確認するまで未検証とする。
