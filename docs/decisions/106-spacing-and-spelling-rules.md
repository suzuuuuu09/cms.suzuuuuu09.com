# ADR-106: 全角文字の間のスペースと技術名の表記を校正する

## Status

Accepted

## Date

2026-12-21

## Context

[ADR-044](044-lint-and-link-title.md) の初期設定では、次の2つを見つけられない。

- 「ピンを クリック」のような、全角文字の間に残った半角スペース。
- 「githubを」のような、技術名の表記ゆれ。

校正は警告だけとし、自動では直さない（ADR-044）。Web と CLI は、同じ設定ファイルから生成したワーカーを使う（[ADR-078](078-browser-textlint.md)、[ADR-081](081-cli-local-lint.md)）。

## Decision

1. **初期設定に `ja-no-space-between-full-width` と `prh` を足す。** 設定ファイルは Web と CLI で共通の `packages/api-contract/src/textlint/textlintrc.json` で、既存のルールとオプションは変えない。どちらも MIT ライセンスで、費用はかからない。
2. **辞書は `packages/api-contract/src/textlint/prh.yml` に置く。** `portfolio-content` の記事でよく使う技術名から29語を選んだ。ワーカーの生成時に script-compiler が辞書を埋め込むため、実行時にファイルは読まない。
3. **ドメイン・パス・パッケージ名・タグの一部になっている語は警告しない。** `prh` はリンクの中を調べないが、`github.com/owner` のようにスキームのない書き方は本文として扱う。そのため、辞書の正規表現で前後の文字を確かめる。語を足すときも同じ形で書く。
4. **小文字でも正しい語は辞書に入れない。** Git・Nix・fish・Mason は、コマンド名や一般の語としても使う。
5. **設定画面で `prh` を上書きしても、辞書は残す。** 上書きはオプションを丸ごと置き換えるため、そのままでは `"prh": true` やオプションの指定で辞書がなくなる。`prh` は辞書がないとエラーになり、ほかのルールの校正も止まる。ADR-078 の `@textlint/script-compiler` のパッチで、`prh` だけは埋め込んだ辞書の上に重ねる。ワーカーはファイルを読めないので、`rulePaths` の上書きは無視する。`false` を指定すれば止められる。

## Alternatives Considered

- **`preset-ja-spacing` を入れる**：半角と全角の間のスペースなど、頼まれていない指摘も増え、ADR-075 の整形とも重なる。
- **`prh` の辞書を設定 JSON に文字列で書く**：YAML を JSON の文字列に入れることになり、語を足しにくい。
- **語の境界を `\b` だけで判定する**：`github.com` の `github` も警告してしまう。
- **保存時の整形で直す**：固有名詞の区切りなど、正しいスペースまで消してしまう。

## Consequences

- 記事34件で変更前後のワーカーを比べ、既存ルールの指摘133件がすべて同じことを確かめた。新しい指摘は、`prh` が21件、`ja-no-space-between-full-width` が5件だった。
- 「カプセルホテル ふらる」のような固有名詞の区切りも警告する。カタカナどうしの間は警告しない。
- 太字の中は `prh` で調べるが、斜体・引用・リンクの中は調べない（ルールの初期値のまま）。
- ワーカーは約23KB大きくなる（約1.29MBから約1.31MB）。
- CLI は `install:local` をやり直すまで古いルールで校正する。開発サーバーは生成物があると作り直さないので、`apps/cms/public/textlint/` を消してから起動するか、`pnpm build` を実行する。

## 追記（2027-01-01）：`prh` の辞書を残す処理は上流のものを使う

`@textlint/script-compiler` 0.19.0 に同じ処理が入ったため、決定5のパッチを外した（[ADR-078](078-browser-textlint.md) の追記）。`rulePaths` の上書きを無視することと、`false` で止められることは変わらない。
