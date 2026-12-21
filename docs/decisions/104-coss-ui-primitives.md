# ADR-104: 共通 UI 部品の大きさ・角丸・状態表現を coss ui にそろえる

## Status

Accepted

## Date

2026-12-21

## Context

[ADR-103](103-zen-theme-tokens.md) で、配色を Zen テーマの変数にそろえた。しかし `apps/cms/src/components/ui/` の共通部品は、作った時期ごとに角丸、無効のときの薄さ、フォーカスの表し方がばらばらだった。利用者からは、coss ui を手本にして、静かで締まった業務ツールの手触りにそろえるよう依頼があった。

coss ui の実際のソース（`https://coss.com/ui/r/<name>.json` の button・badge・card・dialog・tabs・input・segmented-control）を読んで、大きさ、角丸、状態表現を確かめた。

## Decision

1. **高さの段階をそろえる。** ボタンは sm・default・lg が h-8・h-9・h-10、アイコンだけのボタンは h-9 にする。入力欄は枠を含めて h-9 相当（上下の余白は `calc(--spacing(2)-1px)`）にし、default のボタンと高さを合わせる。タブは h-10 のままにする。タッチ画面で 44px を確保する規則（[ADR-086](086-ux-hardening-after-production.md) Decision 6 のグローバル規則）は変えない。coss ui は小さい画面ほど部品を高くするが、この CMS はポインターの種類で高さを分けている（`pointer-coarse`）ので、その仕組みを引き続き使う。
2. **角丸を部品の役割で分ける。**
   - ボタンと入力欄：`rounded-lg`（`--radius`）
   - セグメントの外枠：`rounded-lg`、中の項目：`rounded-md`
   - バッジ：`rounded-sm`
   - ダイアログとカード：`rounded-xl`
3. **状態の表し方をそろえる。**
   - 無効：`opacity-64`
   - ボタンのフォーカス：`ring-2` と `ring-offset-1`
   - 入力欄のフォーカス：枠を `--ring` の色にし、`ring-[3px] ring-ring/24` を重ねる
   - 入力欄のエラー（`aria-invalid`）：枠とフォーカスリングを `--destructive` の色にする
   - ホバー：塗りや文字の色を変えるだけ。拡大や移動はしない。押したときに縮む動き（[ADR-099](099-mobile-feel-and-sheet-motion.md)）は残す。
4. **影を減らす。** バッジとカードの影はなくす。影を付けるのは、セグメントで選んだ項目の `shadow-xs` と、浮かせて出す面（ダイアログ・メニュー）の `shadow-lg` だけにする。
5. **ダイアログの下端を面にする。** coss ui の DialogFooter にならい、フッターに薄い `bg-muted` の面を付ける。キャンセルや実行のボタンが置かれる場所であることを、罫線だけでなく面でも示す。
6. **全体のフォーカス輪郭を `@layer base` に移す。** [ADR-089](089-phone-first-screens.md) Decision 7 の `:where(...):focus-visible` の輪郭線は、レイヤーの外に書かれていた。レイヤーの外の CSS は、詳細度に関係なく Tailwind のユーティリティより優先される。そのため、ボタンや入力欄に付けた `focus-visible:outline-none` が効かず、2px の輪郭線とリングが二重に出ていた。この規則を base レイヤーに移し、部品が自分で決めたフォーカスの見た目を優先させる。素のリンク、行のボタン、summary には、これまでどおり輪郭線が出る。
7. **変えないもの。**
   - Props と `<dialog>` の閉じ方（[ADR-100](100-quiet-single-screen-editor.md) Decision 11）
   - キーボード操作
   - タブの帯が滑る仕組み
   - バッジの赤：薄い赤の面にすると、サイドバーの上で WCAG AA を下回るおそれがあるので、塗りつぶしのまま残す。

## Alternatives Considered

- **coss ui の部品をそのまま取り込む（shadcn CLI）**：Base UI など新しい依存が入る。依存を増やさない方針に反するので、クラスの考え方だけを取り入れた。
- **画面の幅で高さを変える（coss ui の `sm:` の段階）**：この CMS ではタッチ画面の判定（`pointer-coarse`）で 44px を確保しているので、仕組みを二重にしない。
- **ダイアログの背景をぼかす（`backdrop-blur`）**：静かな見た目にするという依頼に合わず、古い端末では描画も重い。

## Consequences

- 部品ごとに書いていた角丸や薄さの違いがなくなり、画面をまたいでも同じ手触りになる。
- 入力欄のフォーカスが、太い輪郭線から、枠の色の変化と薄いリングに変わる。
- 呼び出し元で付けている上書きのクラスは、tailwind-merge で今までどおり優先される。
