# ADR-081: CLIのローカル校正

## Status

Accepted

## Date

2026-12-10

## Context

[ADR-047](047-cli-design.md)は `cms article lint <id>`（`--file` で未保存のMarkdownも）を定め、textlintをCLI内でローカルに実行し、Web UIとバンドル対象のルール・現在の設定を共有し、本文を校正のためにAPIへ送らず、任意のルールコードを動的に取得・実行せず、指摘の件数にかかわらず成功なら終了コード0とした。設定の取得時に互換性を確かめ、未対応の設定では該当操作だけ止める。

Webの校正は、`@textlint/script-compiler` がビルド時に生成するワーカー（約1.29MB）とkuromojiの辞書（約4.8MB）で動く（[ADR-078](078-browser-textlint.md)）。ルールの多くは `fs` で辞書を読むため、CLIの単一ファイル（[ADR-064](064-cli-minimum.md)）にtextlintとルールをそのままバンドルすると動かない。

## Decision

- （パッチは2027-01-01に外した。下の追記を参照）CLIはWebと同じ設定ファイル（`packages/api-contract/src/textlint/textlintrc.json`）と同じパッチを当てた script-compiler で生成したワーカーを使う。生成はWebのビルドと共通のスクリプト（`scripts/generate-textlint-worker.mjs`）で行い、CLIのビルドではワーカーと辞書を `packages/cli/dist/textlint/` に生成する（単一ファイルの `cms` 本体には入れない）。`install:local` は本体に加えて生成物を `${XDG_DATA_HOME:-~/.local/share}/cms/textlint/` にも置き、CLIはビルド出力の隣とデータディレクトリの順で探す。
- `cms article lint` は、Node.jsの `worker_threads` でそのワーカーを読み込み、`self`・`importScripts`・`location`・`fetch`（辞書の読み込み）・`postMessage`/`addEventListener` を最小のシムで動かす。隔離の目的は、ホストのグローバルを汚さないことと、ワーカーが同期的に止まり続ける場合も含めて確実に止められることである。メッセージは structured clone でやり取りするため、`merge-config` の `rules` も複製されて渡り、ホストのオブジェクトへの参照は渡らない。成功・失敗・時間切れ（30秒）のいずれでもワーカーは `terminate()` で終了させる。（`fetch` の範囲は2027-01-01に置き換えた。下の追記を参照）`fetch` は、パッチで埋め込まれる `/textlint/kuromoji-dict/kuromojin.dict` などの相対パスをワーカーのディレクトリ内のファイルに対応させるだけで、スキーム付きURL（http(s)・file:など）、プロトコル相対URL、ディレクトリ外のパスは拒否する。ネットワークからは何も読まない。
- 設定は毎回 `GET /api/settings` の `textlint.rules` を読み、空でなければWebと同じく `merge-config` で重ねる。設定がスキーマに合わないときは `SETTINGS_UNSUPPORTED` で止める（検証する範囲は[ADR-121](121-cli-tolerant-settings-and-doctor.md)で校正の設定だけに狭め、未知の項目は無視するよう置き換えた）。`--file` だけで記事IDを指定しない場合も設定は読む（Webと同じ結果にするため）。`--file` の本文は保存時の整形をせず、そのまま校正する（ADR-121で、整形してから校正する `--formatted` を足した）。
- 出力は指摘ごとに `行:列 ルールID メッセージ`。`--json` では `{ messages: [{ line, column, ruleId, message }] }`。指摘があっても終了コードは0とする。ワーカーや辞書が見つからないときは `TEXTLINT_UNAVAILABLE` で止め、`install:local` のやり直しを案内する。ワーカーの実行エラーや30秒の応答なしは `TEXTLINT_FAILED` で止める。

## Alternatives Considered

- **textlintとルールをCLIにバンドルする**：辞書を `fs` で読むルールが動かない。
- **textlintとルールを `node_modules` ごと配る**：単一ファイルの配布（ADR-064）をやめることになり、Webと別の解決結果になり得る。
- **ワーカーと辞書を単一ファイルに埋め込む**：約6MB増え、校正しないコマンドの起動も遅くなる。
- **ワーカーをCMSから取得する**：ADR-047の「ルールコードを動的に取得しない」に反する。
- **`node:vm` のコンテキストで実行する**：ホストの `fetch` やコンストラクタを渡すとvm内コードからホストの `Function` へ到達できて隔離にならず、`rules` もlive参照になる。また同期ハングを止められず、残したタイマーがCLIの終了を妨げ得る。

## Consequences

- CLIとWebの校正結果は、同じ版のCLIとWebを使う限り一致する。CLIを更新しないと、Webとルールの版がずれる。
- `~/.local/share/cms/textlint/`（または `XDG_DATA_HOME` 下）がなく、ビルド出力の隣にも生成物がないと校正できない。
- ワーカー生成でCLIのビルドに約5秒増える。生成した実ワーカーをNodeで動かし、ai-wordsを含む指摘が返ることと、`merge-config` でルールを消すとその指摘が消えることを確認した。同期的に止まり続ける偽ワーカーも、時間切れで確実に終了できることをテストで確認した。
- macOS・WSLでの動作と、実際の起動時間は未検証とする。

## 追記（2027-01-01）：辞書の置き場所と `fetch` のシムを変えた

`@textlint/script-compiler` 0.19.0 への移行（[ADR-078](078-browser-textlint.md) の追記）で、パッチはなくなり、辞書はワーカーの隣の `kuromojin.<ハッシュ>.dict` になった。ワーカーは辞書を絶対URLで読むため、`fetch` のシムは、`file:` のURLと相対パスのうち、ワーカーのディレクトリ内を指すものだけを許す。ほかのスキーム、ディレクトリ外のパス、外を指すシンボリックリンクは、これまでどおり拒否する。
