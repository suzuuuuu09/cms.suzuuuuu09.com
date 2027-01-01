# ADR-078: ブラウザでのtextlintの実行方式

## Status

Accepted

## Date

2026-12-10

## Context

[ADR-044](044-lint-and-link-title.md)は、textlintをブラウザのWeb Workerで入力停止1秒後に実行し、CodeMirrorに警告を表示すると決めた。自動修正・公開阻止はせず、本文をサーバーへ送らず、文書のバージョンと結果を対応させ、失敗しても編集・保存を続ける。設定は同ADRのJSONを初期値とし、同期する設定（`settings.textlint.rules`、[ADR-073](073-settings-schema-and-api.md)）で変えられる（R-11、R-27）。

既存ルールの多く（`ja-no-abusage`・`prh` を使うプリセットなど）は `fs`/`path` で辞書を読み、esbuildやViteでそのままバンドルすると失敗する。形態素解析（kuromoji）の辞書は約4.8MBある。textlint公式の `@textlint/script-compiler`（webpack）では、ADR-044の設定から読み込み可能なワーカー（約1.29MB、gzip約355KB）と辞書が作れることを手元で確かめた。

ただし script-compiler 0.18.5 は、形態素解析の辞書パスとして jsDelivr CDN のURL（`https://cdn.jsdelivr.net/npm/kuromoji@0.1.2/dict`）を生成コードに埋め込むため、そのままでは初回の校正時に辞書を第三者CDNから実行時取得してしまう。これは `pnpm-lock.yaml` の管理外で、Cloudflare Accessの保護外にもなる。現在の kuromojin 3.1.0 の辞書は単一ファイル `kuromojin.dict`（実測4,835,848 bytes）で、辞書パスが `.dict` で終わるとその1ファイルを読み込む。辞書パスを同じオリジンの `/textlint/kuromoji-dict/kuromojin.dict` に変え、辞書ファイルはlockfile固定の kuromojin パッケージからコピーして配信する。

ADR-044の設定に含まれる `textlint-rule-preset-ai-words-ja@1.2.1` は、そのままではワーカーの読み込み時に `Cannot read properties of undefined (reading 'no-ai-words')` で落ちる。script-compiler 0.18.5 の生成コードはプリセットのdefault importを `.rules[...]` で直接読み、単体ルールのように `__esModule` のアンラップ（`@textlint/module-interop` と同じ処理）をしない。ai-wordsは `__esModule` つきのCommonJSで `exports.default = { rules }` と包んでいるため、`rules` が `undefined` になる。生成コードにアンラップを追加すると、ai-wordsを含む設定でワーカーが動くこと（約1.29MB、gzip約351KB、Node上で1回の校正に約0.5〜0.7秒）を確かめた。

## Decision

### ワーカーの生成

- （2027-01-01に置き換えた。下の追記を参照）`@textlint/script-compiler` でADR-044の設定からワーカー（`textlint-worker.js`）を生成し、辞書（`kuromoji-dict/kuromojin.dict`）はlockfile固定の kuromojin パッケージからコピーする。生成物はリポジトリに入れず、Viteのプラグインがビルド時（`vp build`、`void deploy` の内部ビルドを含む）には毎回、開発サーバー起動時には生成物がないときだけ作り、静的アセット `/textlint/` として配信する。ワーカー生成後と辞書コピー後に各ファイルの存在（辞書はコピー元とのサイズ一致）を検証し、欠けたらビルドを失敗させる。依存はpnpmの通常のバージョン範囲と `pnpm-lock.yaml` で固定し、実行時に外部から取得しない（ADR-044）。
- （2027-01-01に置き換えた。下の追記を参照）`@textlint/script-compiler@0.18.5` には、pnpmの `patchedDependencies` で次の修正を当てる。プリセット内ルールを読む前に `__esModule` ならば `default` を取るアンラップ、辞書パス（`KUROMOJIN_DIC_PATH`）をCDN URLから同じオリジンの `/textlint/kuromoji-dict/kuromojin.dict` に変える指定、およびプリセット名への boolean 指定を配下の全ルールへ当てるよう `assignConfig` の照合を直す修正である。2026-12-21に [ADR-106](106-spacing-and-spelling-rules.md) で、`prh` を上書きしても辞書を残す修正を加えた。ADR-044の設定（ai-wordsを含む）はそのまま使う。上流で直ったら修正を外す。`@textlint/script-compiler` は、このpatchが当たる版であるため `0.18.5` に完全固定する（通常のバージョン範囲ではpatchが当たらない更新で生成物が壊れる）。
- 静的アセットはWorkersの静的アセット（1ファイル25MiBまで）として配信し、Cloudflare Accessの保護下に置く。追加の固定費は発生しない。

### 実行

- エディターは入力停止1秒後に本文全体を `{command: "lint", id, text, ext: ".md"}` でワーカーへ送り、`lint:result` の `id` が最新の要求と一致するときだけ表示する。古い結果は捨てる。校正の設定（ルールと除外する語句）の中身が変わったときも、本文を編集しなくても約1秒後に校正し直す（2026-12-30追記）。
- 表示は `@codemirror/lint` を使い、警告（severityは`warning`）として本文に下線とホバーの説明を出す。自動修正・クイックフィックスは出さない。
- `settings.textlint.rules` が空でないときは、ワーカーの `merge-config` で初期値に重ねる。重ねた設定はワーカー内に残り続けるため、同期設定が変わったら（空に戻った場合も含む）ワーカーを作り直し、空でなければ新しいワーカーへ改めて重ねる。プリセット名への boolean 指定（例：`preset-ai-words-ja: false`）は配下の全サブルールへ適用する（上記のpatchで照合を直す）。バンドルにないルール名は無視され、任意のコードは実行しない。
- ワーカーの読み込みや実行に失敗したときは警告を出さないだけとし、編集・保存は止めない。
- （2027-01-01に置き換えた。下の追記を参照）次のパッケージは、pnpmの厳格な解決で見つからないため直接の開発依存にする。ADR-044の「推移的パッケージを直接依存にしない」の例外とする。生成コードがimportする `@textlint/kernel`・`@textlint/config-partial-parser`・`@textlint/module-interop`、および script-compiler が設定の読み込み時に強制的に注入して解決するプラグイン `@textlint/textlint-plugin-text`・`@textlint/textlint-plugin-markdown` である。`textlint` パッケージ自体は生成に不要なため直接の開発依存にしない（削除しても生成できることを確認済み）。

### 範囲

- 今回は校正の表示までとし、設定画面でのルール変更（R-27）は後続のPRで扱う。

## Alternatives Considered

- **Viteのワーカーとして `@textlint/kernel` とルールを直接バンドルする**：辞書を `fs` で読むルールが動かず、ルールごとの差し替えが必要になる。
- **ai-wordsを外す、またはラッパーパッケージ経由でルール単体を指定する**：前者はADR-044の初期設定を変え、後者は自前のパッケージが増える。生成コードへのアンラップ追加のほうが小さい。
- **辞書を既定のCDN（jsDelivr）から実行時に取得する**：`pnpm-lock.yaml` の管理外でCloudflare Accessの保護外となり、CDNの障害・改変・CSP制限で校正が無言で失敗し得る。ADR-044の「稼働中に未検証の最新版を動的取得しない」に反する。
- **生成物をリポジトリに入れる**：約6MBの生成物が依存更新のたびに差分になり、`pnpm-lock.yaml` との一致を保証できない。
- **サーバー（Workers）で校正する**：本文をサーバーに送らないというADR-044に反し、CPU時間の制限もある。

## Consequences

- ビルドにwebpack（script-compilerの依存）が加わり、ビルド時間が延びる。
- 初回の校正は、同じオリジンの辞書（`kuromojin.dict`、実測4,835,848 bytes）の読み込みを含むため遅い。以降はブラウザのHTTPキャッシュとワーカーの再利用で短くなる。現在のkuromojinの辞書ローダーはfetchのみで、IndexedDBへのキャッシュは行わない。
- 実ブラウザ・スマホでの読み込み時間と端末負荷は、本番で確認するまで未検証とする。

## 追記（2027-01-01）：script-compiler 0.19.0 への移行でパッチを外した

`@textlint/script-compiler` 0.19.0 に、`__esModule` のアンラップ（[textlint/editor#135](https://github.com/textlint/editor/pull/135)）、辞書をCDNから読まない構成（textlint/editor#138）、`prh` を上書きしても辞書を残す修正（textlint/editor#140）が入った。「ワーカーの生成」と「実行」の次の点を、この追記で置き換える。

- **パッチと完全固定をやめる。** 依存は `^0.19.0` とし、ほかの依存と同じく `pnpm-lock.yaml` で固定する。
- **辞書は script-compiler が出力する。** ワーカーと同じディレクトリの `kuromojin.<ハッシュ>.dict` で、ワーカーは自分のURLを基準に読む。kuromojin パッケージからのコピーと `kuromoji-dict/` はなくした。生成後に、ワーカーと辞書の両方があることを確かめる。
- **プリセット名への boolean 指定は、送る前に展開する。** 上流では未対応（[textlint/editor#87](https://github.com/textlint/editor/issues/87)）のため、`textlintConfigOverride`（`packages/api-contract/src/settings.ts`）が配下の全サブルールへの指定に直してから `merge-config` へ渡す。WebとCLIで共通である。保存する設定の形は変わらない。
- **直接の開発依存を減らす。** 生成コードは、kernel などを script-compiler 自身の依存から読むようになった。`@textlint/config-partial-parser` と `@textlint/textlint-plugin-text` は外し、テストで使う `@textlint/kernel`・`@textlint/module-interop`・`@textlint/textlint-plugin-markdown` だけを残す。

`portfolio-content` のMarkdown 38件を変更前後のワーカーで校正し、初期設定の指摘159件がすべて同じことを確かめた。プリセットと `prh` の上書き、除外する語句を含む7通りの設定も、10件で同じ結果だった。開発サーバーのChromiumで、校正の警告が出ることも確かめた。
