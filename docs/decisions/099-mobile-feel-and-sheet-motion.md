# ADR-099: スマホの操作感とシート・ダイアログの出入りの動き

## Status

Accepted（`theme-color` の値、シート・ダイアログの出入りの時間、一覧の順に出る動きは [ADR-100](100-quiet-single-screen-editor.md) Decision 1・10 で置き換え）

## Date

2026-12-13

## Context

[ADR-086](086-ux-hardening-after-production.md) でスマートフォン主体の方針を決め、押せる場所の大きさなどを整えた。その後コードを点検したところ、スマホの操作感と、シート・ダイアログの出入りの動きに不足が見つかった（Issue #140）。

- `-webkit-tap-highlight-color` が未設定で、タップのたびに灰色の点滅が出る
- `touch-action: manipulation` が未設定で、タップの反応が遅れることがある
- 共有の `Button` に押したときの反応がない
- `overscroll-behavior` が未設定。画面全体は `h-dvh` の中でスクロールするので、端で引っ張ると Android では再読み込み、iOS ではページ全体が揺れる。シートの中のスクロールが後ろのページへ伝わる
- 長押しでボタンの文字が選択される
- `theme-color` がなく、ステータスバーの色が画面と合わない（テーマはクラスで切り替えている）
- 下から出るシート（`ResponsivePane` の bottom）、左のドロワー（記事一覧）、ダイアログ（`DIALOG_CLASS`）が動きなしで出たり消えたりし、どこから来たかが分からない

## Decision

- **タップの点滅を消し、タップの遅れをなくす。** `html` に `-webkit-tap-highlight-color: transparent` と `-webkit-text-size-adjust: 100%` を置く。`button`、`a`、`summary`、`select`、`label`、`[role="button"]` に `touch-action: manipulation` を置く。
- **引っ張りを止める。** `html, body` に `overscroll-behavior: none` を置く。シート・ダイアログの中のスクロール領域（`ResponsivePane` の `<dialog>` と `DIALOG_BODY_CLASS`）に `overscroll-contain` を置き、後ろのページへ伝わらないようにする。
- **ボタンの長押しで文字を選択させない。** `button`、`summary`、`[role="button"]` に `user-select: none` を置く。本文やエラー文はコピーできる必要があるので、`body` には付けない。
- **共有の `Button` に押したときの縮みを付ける。** `active:scale-[0.97]` とし、Tailwind v4 の `scale-*` は独立した `scale` プロパティを出すので、`transition` の対象に `scale` を含めて 150ms、`--ease-out-strong`（`cubic-bezier(0.23, 1, 0.32, 1)`）で動かす。押した感触は短くないと遅く感じるため、150ms に限る。
- **シート・ドロワー・ダイアログの出入りを CSS で動かす。** `@starting-style` で開く前の状態を指定し、閉じるときは `display` と `overlay` を `allow-discrete` で遷移させる。開くときは遅め（シート・ドロワーとスマホのダイアログは 300ms、PC のダイアログは 200ms）、閉じるときは速め（200ms／150ms）にする。曲線は `--ease-drawer`（`cubic-bezier(0.32, 0.72, 0, 1)`）を開くとき、 `--ease-out-strong` を閉じるときと背景（`::backdrop`）に使う。背景は本体に合わせて透明度を動かし（開く 300ms／閉じる 200ms）、色は既存の `backdrop:bg-black/40` のままにする。`ResponsivePane` は閉じるときに `dialog.close()` を呼び、要素はマウントされたままなので閉じる動きが出る。ほかのダイアログがアンマウントで閉じる場合は、閉じる動きが出なくてよい。
- **テーマに合わせた `theme-color` を置く。** `void.config.ts` の `head.meta` に `#f7f9fb` を置き、`applyTheme` が dark のとき `#111419`、そうでないとき `#f7f9fb` に切り替える（なければ作る）。値は `--background` の oklch を hex にしたもので、`theme-color` での oklch の対応がブラウザでまちまちなため。
- **動きは頻度の低い操作に限る。** 1 日に何十回も使う操作（記事一覧の順番に出る動き、記事の切り替え、キーボード操作、本文）は動かさない。動かすと遅く感じるため。
- **`prefers-reduced-motion` では動きを即時にする。** 既存の規則（0.01ms）をそのまま使い、シート・ダイアログ・ボタンの押下も実質瞬時にする。

## Alternatives Considered

- **`viewport-fit=cover` と safe area**：PWA ではなくブラウザで使うので、余白はブラウザが確保している。入れると全画面に余白の指定が必要になる。
- **JavaScript のアニメーションライブラリ**：依存を増やさず、CSS の `@starting-style` と `allow-discrete` で足りる。
- **一覧の順番に出る動き・記事の切り替えの動き**：頻度が高く、動かすと遅く感じる。

## Consequences

- Safari は `overlay` 未対応で、閉じる動きが出ない（開く動きは出る）。許容する。
- タップの点滅・引っ張り・ステータスバーの色は、実機での確認が必要（未確認）。コードからは確かめられない。
- 閉じる動きが出るのは、`dialog.close()` で閉じ、要素をマウントしたままにする `ResponsivePane` だけ。アンマウントで閉じるダイアログは、これまでどおり瞬時に閉じる。
