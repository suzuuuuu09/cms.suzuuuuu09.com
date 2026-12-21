# 編集して保存する

入力は約0.5秒で端末に保存され、その後 GitHub の下書きに保存される。保存前に閉じても、開き直すと続きから再開する。

## Sub-features

- `edit-local` は入力を端末に保存する。
- `edit-resume` は開き直したときに未同期の入力を戻す。
- `edit-shortcut` は Ctrl+S / Cmd+S で端末にだけ保存する。
- `edit-remote` は「今すぐ GitHub に保存」で GitHub の下書きに保存する。
- `edit-format` は手動の保存と Ctrl+S で、日本語と英数字の間に空白を入れ、ゼロ幅スペースを消す。
- `edit-lint` は入力が止まると校正の警告を下線で示す。
- `edit-auto` は入力が止まって30秒後に、操作なしで GitHub に保存する。
- `edit-preview` は公開時の見た目を表示する。

## How to get to it (user POV)

- 記事を開き、本文・題名・「記事情報」の Frontmatter のどれかを変える。
- GitHub への保存は、上端の状態表示を押す。未同期の変更があるときだけ「今すぐ GitHub に保存」ボタンになる。
- プレビューは上端の「プレビュー」。もう一度押す（「編集」）と戻る。

## Driving it with cms-verify

Preconditions:

- `$V browser open 'http://localhost:5199/edit?id=blog/phase0-hello-world.md'` のあと `wait 2500` している。
- 状態は `$V browser eval 'document.querySelector("main [role=status]").innerText'` で読む。

- **入力。** `$V browser click .cm-content`、`press Control+End`、`keyboard type " verify-edit"`、`wait 1200`。状態が「端末に保存済み・GitHub 待ち」になる。
- **まだ送られていない。** `$V api 'articles/item?id=blog/phase0-hello-world.md'` に `verify-edit` がない。
- **再開。** 30秒以内に同じ URL を `open` し直し、`wait 2500`。`get text .cm-content` に `verify-edit` があり、状態は「GitHub 待ち」のまま。
- **ショートカット。** `$V browser press Control+s`、`wait 1200`。状態は「GitHub 待ち」のまま変わらない。
- **GitHub へ保存。** `$V browser find role button click --name "今すぐ GitHub に保存"`、`wait 1500`。状態が「GitHub と一致（時刻 保存）」になり、`$V api` の本文に `verify-edit` が入る。
- **自動保存。** 追記して `wait 33000`。何も押さずに「GitHub と一致」になる。
- **校正。** 本文の末尾で `press Enter` を2回、`$V browser keyboard inserttext "ピンを クリックします。githubを使います。"`、`wait 6000`。`$V browser eval '[...document.querySelectorAll(".cm-lintRange")].map(e => e.textContent)'` が空白と `g` の2件を返す。
- **整形。** 続けて `$V browser keyboard inserttext $'日本\u200bAPI `co\u200bde`'`、`press Control+s`、`wait 1200`。`get text .cm-content` の `githubを` が `github を` に、`日本` と `API` の間が空白1つになる。`press Control+z` の1回で整形前に戻る。保存して `$V api` で読むと、コードの中の U+200B だけが残っている。
- **プレビュー。** `$V browser find role button click --name プレビュー`、`wait 2500`。`snapshot -s '[aria-label="公開前プレビュー"]'` に見出しと本文が出る。`$V browser find role button click --name 編集 --exact` で編集に戻る。
- **スマホ。** `set viewport 390 844` で追記し、`$V browser find role button click --name "今すぐ GitHub に保存"`。状態が「GitHub と一致」になる。

## Gotchas

- `.cm-content` の文字列は見た目どおりで、カーソルのない行の `## ` などは隠れる。原文は `$V api` の `body` で比べる。
- スマホ幅の状態は「一致」のような短い語で見え、`innerText` は長い文も一緒に返す。
- 警告の下線は指摘の先頭1文字だけに付く。説明はマウスを重ねると `.cm-tooltip-lint` に出る。
- 再開の確認に30秒以上かけると、自動保存が先に働き、再開を確かめたことにならない。
- サーバーを再起動すると、モックの記事は戻るがブラウザの IndexedDB は残り得る。`stop` はブラウザも閉じるので、必ず `stop` を通す。
