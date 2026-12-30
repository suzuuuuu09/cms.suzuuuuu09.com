# 設定ダイアログ

画像・動画の変換設定と textlint のルール上書きを確認・保存するダイアログ。

## Sub-features

- `settings-save` は設定を保存し、開き直しても残る。
- `settings-validate` は範囲外の値を項目別と上部のエラーで断る。
- `settings-textlint` は `{"prh": false}` で `githubを` の警告を消す。
- `settings-allow` は除外した語句の中の警告だけを消す。
- `settings-reset` は入力欄を初期値へ戻す（保存するまで反映されない）。
- `settings-confirm` は未保存で閉じるときにブラウザ標準の confirm を出す。

## How to get to it (user POV)

- 記事を開いていないときは上端のヘッダーの「設定」ボタンで開く。
- 記事を開いているときは記事一覧（`nav[aria-label="記事一覧"]`）の上部にある「設定」ボタンで開く。1024px 未満では先に記事一覧を開く。

## Driving it with cms-verify

Preconditions:

- `$V browser set viewport 1280 900` で `$V browser open 'http://localhost:5199/edit?id=blog/phase0-hello-world.md'` を開き、`wait 2500` している。

- **開く。** `$V browser find role button click --name 設定 --exact`、`wait 1000`。`dialog[open]` に見出し「設定」が出て、「読み込み中…」が消え、入力欄が有効になる。
- **範囲外を断る。** `$V browser find label '画質（1〜100）' fill 0`、`$V browser click 'dialog[open] button[type="submit"]'`。`dialog[open]` 内に「画質は1〜100の整数で入力してください。」と「1 件の項目を直してください。」が出る。`$V api 'settings'` の `quality` は `75` のまま。
- **保存して開き直す。** `$V browser find label '画質（1〜100）' fill 80`、`$V browser click 'dialog[open] button[type="submit"]'`、`wait 1000`。`dialog[open] [role="status"]` に「保存しました。」が出る。`$V api 'settings'` が `"quality":80` と `"revision":"mock-settings:v1"` を返す。`$V browser find role button click --name 閉じる --exact` のあと開き直しても `80` が残る。
- **textlint を上書き。** ダイアログを閉じ、本文の末尾に `githubを使います。` を入れて `wait 6000`。[編集して保存する](edit-and-save.md) の「校正」の方法で、警告の下線 `g` が出ることを確かめる。`設定` を開き、`find label 'textlintのルール（初期設定への上書き）' fill '{"prh": false}'`、`click 'dialog[open] button[type="submit"]'`、`wait 1000`。`$V api 'settings'` に `"prh":false` が入る。閉じて本文の末尾に文を足し、`wait 6000`。`g` の下線が消える。
- **語句を除外。** 本文に `可もなく不可もなくでした。` と `彼も犬も来た。` を入れ、両方に下線が出ることを確かめる。`設定` を開き、`find label '校正から除外する語句' fill '可もなく不可もなく'` で保存する。閉じて本文の末尾に文を足し、`wait 6000`。前者の下線だけが消える。
- **初期値に戻す。** `設定` を開き、`$V browser find role button click --name '初期値に戻す（保存が必要です）' --exact`。`画質（1〜100）` が `75`、textlint が `{}` に戻る。この時点では `$V api 'settings'` は変わらない。
- **未保存で閉じる。** 続けて `$V browser find role button click --name 閉じる --exact`。ブラウザ標準の confirm（「保存していない変更があります。破棄して閉じますか？」）が出る。`$V browser dialog dismiss` で開いたまま残り、再度 `閉じる` のあと `$V browser dialog accept` で保存せず閉じる。

## Gotchas

- 保存ボタンは `dialog[open] button[type="submit"]` で選ぶ。
- モックの設定はメモリ上にだけ保持される。サーバー稼働中の再読み込みや開き直しでは残るが、`$V stop` と `$V start` の後は初期値（`revision: null`）へ戻る。GitHub の設定ブランチへの保存と競合解消はローカルでは確かめられない。
- 未保存の confirm が出ている間は、`dialog accept` か `dialog dismiss` まで他のブラウザ操作が失敗する。
- textlint の初回実行は約 4.8 MB の辞書読み込みを伴うため警告が出るまで時間がかかる。設定を保存しただけでは再検査が走らず、本文の編集か記事の再読み込みが要る。
