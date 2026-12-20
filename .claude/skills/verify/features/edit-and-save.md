# 編集して保存する

入力は約0.5秒で端末に保存され、その後 GitHub の下書きに保存される。保存前に閉じても、開き直すと続きから再開する。

## Sub-features

- `edit-local` は入力を端末に保存する。
- `edit-resume` は開き直したときに未同期の入力を戻す。
- `edit-shortcut` は Ctrl+S / Cmd+S で端末にだけ保存する。
- `edit-remote` は「保存」で GitHub の下書きに保存する。
- `edit-auto` は入力が止まって30秒後に、操作なしで GitHub に保存する。
- `edit-preview` は公開時の見た目を表示する。

## How to get to it (user POV)

- 記事を開き、本文・題名・「記事情報」の Frontmatter のどれかを変える。
- GitHub への保存は、PC 幅では「保存」ボタン、スマホ幅では上端の状態表示（「今すぐ GitHub に保存」）を押す。
- プレビューは上端の「プレビュー」。もう一度押す（「編集」）と戻る。

## Driving it with cms-verify

Preconditions:

- `$V browser open 'http://localhost:5199/edit?id=blog/phase0-hello-world.md'` のあと `wait 2500` している。
- 状態は `$V browser eval 'document.querySelector("main [role=status]").innerText'` で読む。

- **入力。** `$V browser click .cm-content`、`press Control+End`、`keyboard type " verify-edit"`、`wait 1200`。状態が「端末に保存済み・GitHub 待ち」になる。
- **まだ送られていない。** `$V api 'articles/item?id=blog/phase0-hello-world.md'` に `verify-edit` がない。
- **再開。** 30秒以内に同じ URL を `open` し直し、`wait 2500`。`get text .cm-content` に `verify-edit` があり、状態は「GitHub 待ち」のまま。
- **ショートカット。** `$V browser press Control+s`、`wait 1200`。状態は「GitHub 待ち」のまま変わらない。
- **GitHub へ保存。** `$V browser find role button click --name 保存 --exact`、`wait 1500`。状態が「GitHub と一致（時刻 保存）」になり、`$V api` の本文に `verify-edit` が入る。
- **自動保存。** 追記して `wait 33000`。「保存」を押さずに「GitHub と一致」になる。
- **プレビュー。** `$V browser find role button click --name プレビュー`、`wait 2500`。`snapshot -s '[aria-label="公開前プレビュー"]'` に見出しと本文が出る。
- **スマホ。** `set viewport 390 844` で追記し、`$V browser find role button click --name "今すぐ GitHub に保存"`。状態が「GitHub と一致」になる。

## Gotchas

- `.cm-content` の文字列は見た目どおりで、カーソルのない行の `## ` などは隠れる。原文は `$V api` の `body` で比べる。
- 再開の確認に30秒以上かけると、自動保存が先に働き、再開を確かめたことにならない。
- サーバーを再起動すると、モックの記事は戻るがブラウザの IndexedDB は残り得る。`stop` はブラウザも閉じるので、必ず `stop` を通す。
