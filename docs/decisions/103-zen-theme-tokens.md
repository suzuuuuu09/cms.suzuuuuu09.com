# ADR-103: 配色・角丸・影を Zen テーマの変数にそろえる

## Status

Accepted

## Date

2026-12-21

## Context

利用者から、`apps/cms` の UI を「AI っぽくない、落ち着いた執筆・管理ツール」の質感に整えるよう依頼があった。配色は tweakcn の「Zen Inspired Theme」（Tailwind v4 版）を既存の CSS 変数に統合するよう指定された。制約は次のとおり。

- 色・角丸・影はテーマの変数に寄せる。新しいハードコード色、グラデーション、強い影、ホバー演出は足さない。
- フォントは今の指定を変えない。テーマの `--font-*`（Inter・Playfair Display・JetBrains Mono）は入れない。
- 共通の UI 部品は coss ui、CMS 固有の部品は Dice UI の設計を参考にする。新しいパッケージは入れない。

[ADR-100](100-quiet-single-screen-editor.md) Decision 1 の「静かな紙」は、紙白の背景に藍のアクセントを使っていた。Zen テーマは、生成りの和紙のような背景に墨色の操作部品を置き、藍のような有彩色のアクセントを持たない。

## Decision

1. **`globals.css` の `:root` と `.dark` を Zen テーマの値に置き換える。** `--background` から `--ring` までの色、`--sidebar-*`、`--radius: 0.5rem`、`--shadow-2xs`〜`--shadow-2xl` を取り込み、`@theme inline` で `bg-sidebar` や `shadow-lg` などのクラスに対応づける。`--success`、`--warning`、`--ease-*`、`color-scheme` は今の値を残す。
2. **WCAG AA を満たさない値だけ変える。** `tests/a11y-css.test.ts` の基準を下回る次の値を直し、`globals.css` に元の値を書き残す。
   - ライト：`--muted-foreground` を 0.4688 から 0.44 に、`--destructive` を 0.5771 から 0.52 に暗くする。
   - ダーク：`--muted-foreground` を 0.6348 から 0.71 に明るくし、`--destructive-foreground` を白から背景の墨色に変える。
   - ライトの `--accent`（0.9169）は背景（0.9195）とほぼ同じ色で、ホバーや選択の塗りが見えない。そのため `--secondary` と同じ値にする。
3. **藍のアクセントは廃止する。** リンク、キャレット、フォーカスリング、タブの帯は `--primary`（墨色）になる。改行記号 `↵` の水色は、本文の中で見分けるための目印なので残す。
4. **フォントと字間は変えない。** `--font-*` と `--tracking-*`、`body` の `letter-spacing` は取り込まない。本文、エディター、等幅の指定は今のまま使う。グラフを置く画面がないため、`--chart-*` も取り込まない。
5. **`theme-color` を新しい背景に合わせる。** ライトは `#e9e4d8`、ダークは `#141414` にする（ADR-100 Decision 1 の値を置き換える）。
6. **共通部品を変数に寄せる（coss ui に合わせる）。**
   - Button：ホバー時に要素全体の `opacity` を下げると文字まで薄くなるので、塗りの不透明度を下げる方式（`bg-primary/90` など）に変える。墨色のボタンの上でもフォーカスリングが見えるよう、`ring-offset` を付ける。outline のボタンは `border-input` と `bg-card` にする。
   - ダイアログ：`bg-popover` と `shadow-lg` を使い、PC では `rounded-xl` にする。
   - セグメント：選んだ項目を、`muted` の溝の上に `bg-card` と `shadow-xs` で浮かせる。
7. **画面ごとの面を変数にそろえる。** 記事一覧のペインとドロワーは `bg-sidebar` にする。「…」メニューに直接書かれていた影は `shadow-lg` に、ヘッダー内のメニューの背景は `bg-popover` に置き換える。ダイアログの暗い背景（`backdrop:bg-black/40`）は、テーマに対応する変数がないので残す。

機能、ショートカット、ダイアログの開閉、動き（ADR-100 Decision 10）は変えない。

## Alternatives Considered

- **Zen の値をそのまま使う**：ライトの補助文字と赤、ダークの補助文字と赤いボタンの文字が AA に届かない。ライトの `--accent` ではホバーが見えない。必要な値だけを変えた。
- **藍をアクセントとして残す**：テーマ全体を無彩色の墨でそろえるという依頼に合わない。
- **テーマのフォントも入れる**：利用者がフォントを変えないよう指定した。Web フォントを読み込むと、日本語の表示とエディターの等幅にも影響する。

## Consequences

- [ADR-100](100-quiet-single-screen-editor.md) Decision 1 の配色と `theme-color` は、この ADR で置き換える。[ADR-088](088-ink-and-indigo-visual-system.md) から引き継いだ藍のアクセントもなくなる。
- 背景が少し暗い生成りになり、カードとポップオーバーが背景より明るく見える。
- 表の一括操作バーとファイルアップロードの見た目（Dice UI を参考にするもの）は、この ADR では変えない。必要になったら別の ADR で決める。
