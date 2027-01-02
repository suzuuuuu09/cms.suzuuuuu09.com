# 編集して保存する

入力は約0.3秒で端末に、書く手を止めて約1秒でサーバーの下書きに保存される。送れなかった入力は端末に残り、開き直すと続きから再開する。

## Sub-features

- `edit-local` は入力を端末に保存する。
- `edit-resume` は開き直したときに未同期の入力を戻す。
- `edit-shortcut` は Ctrl+S / Cmd+S で端末にだけ保存する。
- `edit-remote` は「今すぐ保存」で、整形してすぐサーバーに保存する。
- `edit-format` は手動の保存と Ctrl+S で、日本語と英数字の間に空白を入れ、ゼロ幅スペースを消す。
- `edit-lint` は入力が止まると校正の警告を下線で示す。
- `edit-auto` は入力が止まって約1秒後に、操作なしでサーバーに保存する。
- `edit-offline` は通信が切れている間の入力を端末に残し、戻ると送る。
- `edit-tabs` は同じ記事を編集できるタブを1つにする。
- `edit-preview` は公開時の見た目を表示する。

## How to get to it (user POV)

- 記事を開き、本文・題名・「記事情報」の Frontmatter のどれかを変える。
- すぐに保存するには、上端の状態表示（「今すぐ保存」ボタン）を押す。
- プレビューは上端の「プレビュー」。もう一度押す（「編集」）と戻る。

## Driving it with cms-verify

Preconditions:

- `$V browser open 'http://localhost:5199/edit?id=blog/phase0-hello-world.md'` のあと `wait 2500` している。
- 状態は `$V browser eval 'document.querySelector("main [role=status]").innerText'` で読む。

- **入力。** `$V browser click .cm-content`、`press Control+End`、`keyboard type " verify-edit"`、`wait 2500`。何も押さずに状態が「保存済み（時刻）」になり、`$V api` の本文に `verify-edit` が入る。`window.fetch` を記録すると、自動保存の `PATCH /api/articles/item` には `autosave: true` が付き、保存ボタンや競合の解決の `PATCH` には付かない。
- **通信断と再開。** `$V browser set offline on` のあと追記し、`wait 3000`。状態が「端末に保存済み・サーバー待ち」になり、`$V api` の本文には入っていない。`set offline off` で、何も押さずに「保存済み」になる。通信を切ったままタブを閉じ、通信を戻してから記事を開いても、文字が残ってサーバーに入る。
- **ショートカット。** 通信を切って追記し、`$V browser press Control+s`、`wait 1200`。状態は「サーバー待ち」のまま変わらない。確認後に `$V browser set offline off` で通信を戻す。
- **すぐ保存。** `$V browser find role button click --name "今すぐ保存"`。
- **別タブ。** `$V browser tab new 'http://localhost:5199/edit?id=blog/phase0-hello-world.md'`、`wait 2500` で同じ記事を開く。前のタブは裏に回るので、新しいタブで編集できる。前のタブに戻ると、新しいタブの内容が入っていて編集できる。
- **校正。** 本文の末尾で `press Enter` を2回、`$V browser keyboard inserttext "ピンを クリックします。githubを使います。"`、`wait 6000`。`$V browser eval '[...document.querySelectorAll(".cm-lintRange")].map(e => e.textContent)'` が空白と `g` の2件を返す。
- **整形。** 続けて `$V browser keyboard inserttext $'日本\u200bAPI `co\u200bde`'`、`press Control+s`、`wait 1200`。`get text .cm-content` の `githubを` が `github を` に、`日本` と `API` の間が空白1つになる。`press Control+z` の1回で整形前に戻る。保存して `$V api` で読むと、コードの中の U+200B だけが残っている。
- **プレビュー。** `$V browser find role button click --name プレビュー`、`wait 2500`。`snapshot -s '[aria-label="公開前プレビュー"]'` に見出しと本文が出る。`$V browser find role button click --name 編集 --exact` で編集に戻る。
- **スマホ。** `set viewport 390 844` で追記し、`wait 2500`。状態が「保存済み」になる。

## Gotchas

- `.cm-content` の文字列は見た目どおりで、カーソルのない行の `## ` などは隠れる。原文は `$V api` の `body` で比べる。
- スマホ幅の状態は短い語で見え、`innerText` は長い文も一緒に返す。
- 警告の下線は指摘の先頭1文字だけに付く。説明はマウスを重ねると `.cm-tooltip-lint` に出る。
- 約1秒で保存されるので、未同期の状態を見るには、先に `set offline on` で通信を切る。
- `set offline` は、そのときのタブと、後から開くタブに付く。切ったタブを閉じて開き直すときは、`tab new about:blank`、`tab close <元のtN>`、`set offline off`、`open` の順にする。`browser close` は端末の保存データも消すので使わない。
- サーバーを再起動すると、モックの記事は戻るがブラウザの IndexedDB は残り得る。`stop` はブラウザも閉じるので、必ず `stop` を通す。
