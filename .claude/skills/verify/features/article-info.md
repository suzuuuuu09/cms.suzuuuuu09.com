# 記事情報パネル

記事の Frontmatter、見出しの移動、バックリンク、画像一覧、変更履歴をまとめた右側のパネル。

## Sub-features

- `info-frontmatter` は Frontmatter をフォームと YAML で編集し、本文と一緒に保存する。
- `info-issue-jump` は Frontmatter の不備から対象の項目へ移動する。
- `info-outline` はアウトラインの見出しから本文の該当行へ移動する。
- `info-backlinks` はこの記事を参照する記事の一覧を出す。
- `info-assets` は下書き用の画像一覧と空の表示を出す。
- 変更履歴は [破棄と履歴からの復元](discard-and-history.md) を参照する。

## How to get to it (user POV)

- PC 幅では上の行の「記事情報」ボタンで開閉する。最初は閉じている。
- 1024px 未満では「その他の操作」メニューの中の「記事情報」からシートで開く。
- 開いたら上部のタブ（`Frontmatter`・`アウトライン`・`バックリンク`・`画像`・`変更履歴`）で切り替える。

## Driving it with cms-verify

Preconditions:

- `$V browser set viewport 1280 900` で `$V browser open 'http://localhost:5199/edit?id=blog/phase0-hello-world.md'` を開き、`wait 2500` している。

- **開く。** `$V browser find role button click --name 記事情報 --exact`。`aside[aria-label="記事情報"]` が表示され、`Frontmatter` タブが開く。
- **フォームで編集して保存。** `$V browser find label 著者 fill verify-author`、`wait 1200`。状態が「端末に保存済み・GitHub 待ち」になる。`$V browser find role button click --name "今すぐ GitHub に保存"`、`wait 1500`。`$V api 'articles/item?id=blog/phase0-hello-world.md'` の `frontmatterRaw` に `author: verify-author` が入る。
- **YAML で編集して不備を出す。** `$V browser find role button click --name YAML --exact`、`$V browser fill 'section[aria-label="Frontmatter"] textarea[aria-label="Frontmatter（YAML）"]' $'title: Phase 0 Sandbox Draft\nslug: phase0-hello-world\ncategory: invalid\ntags:\n  - cms\n  - phase0\nisPublish: false\ncustomUnknownField: preserved-in-mock\n'`。`section[aria-label="Frontmatter"] [role="alert"]` に `category` の不備と「（修正する項目へ移動）」が出る。
- **不備から項目へ移動。** `$V browser find role button click --name フォーム --exact` のあと、アラート内のボタンを `click 'section[aria-label="Frontmatter"] [role="alert"] button'` で押す。`$V browser eval 'document.activeElement?.labels?.[0]?.textContent'` が `カテゴリー` になる。
- **直して保存。** `$V browser select 'section[aria-label="Frontmatter"] select' tech` で不備が消える。`"今すぐ GitHub に保存"` で保存し、`$V api 'articles/item?id=blog/phase0-hello-world.md'` に `category: tech` と `customUnknownField: preserved-in-mock` が残る。
- **アウトライン。** `$V browser find role button click --name アウトライン --exact`、`$V browser find role button click --name "Phase 0 Sandbox Draft" --exact`。`$V browser eval '!!document.activeElement.closest(".cm-editor") && document.querySelector(".cm-activeLine")?.textContent'` が `# Phase 0 Sandbox Draft` を返す。
- **バックリンク。** `$V browser find role button click --name バックリンク --exact` で「この記事を参照している記事はありません。」が出る。本文に `/about` を足して保存し、`/edit?id=about.md` を開いて `バックリンク` タブを見ると `Phase 0 Sandbox Draft` が並ぶ。`$V api 'articles/backlinks?id=about.md'` に `blog/phase0-hello-world.md` が入る。
- **画像タブ。** `$V browser find role button click --name 画像 --exact`。`section[aria-label="画像"]` に「画像はありません。」が出る。`find role button click --name 未使用を確認 --exact` で「未使用の画像はありません。」が出る。`$V api 'assets/list?scope=draft'` が空配列を返す。
- **スマホ幅。** `$V browser set viewport 390 844` で開き直し、`$V browser click 'summary[aria-label="その他の操作"]'`、`$V browser find role button click --name 記事情報 --exact`。`dialog[open][aria-label="記事情報"]` が下から開く。閉じるは `find role button click --name 記事情報を閉じる --exact`。

## Gotchas

- PC 幅の開閉状態はブラウザに保存される。開いたまま次の記事へ行くと最初から開いている。
- 記事編集画面の保存ボタンの `aria-label` は `今すぐ GitHub に保存（状態：…）` と状態文を含むため、`--exact` は付けない。
- YAML が壊れている間は「フォーム」を押しても切り替わらず、不備ボタンは YAML 入力欄へ移動する。
- ローカルのモックでは R2 の資格情報がないためアップロードが 503 で拒否される。「画像」タブでの一覧表示・挿入・削除と「索引を再構築」の成功は確かめられない。
- Frontmatter に不備がある間は GitHub へ保存されない。直してから次の手順へ進む。
- 種データの記事には互いにリンクがない。バックリンクの一覧表示には手順どおり参照を足す必要がある。
