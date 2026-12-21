# CMS の機能マップ

利用者から見た機能と、その確かめ方の正本。操作の前にこの索引を読み、該当する機能のファイルを手順として使う。

## 前提

- `$V start` と `$V login` が終わり、`$V doctor` が `ok` を返している（`V=.claude/skills/verify/scripts/cms-verify`）。
- 記事は種データの3件だけ。違う場合は `stop` と `start` で戻す。
- 各ファイルの `open` の URL はポート 5199 の場合。
- 「記事情報」を押す手順は、パネルが閉じている状態から始める。PC 幅では開閉が記憶され、開いているときに押すと閉じる。`$V browser eval '!!document.querySelector("aside[aria-label=\"記事情報\"]")?.offsetParent'` が `true` なら押さない。
- 特記がなければ PC 幅（`$V browser set viewport 1280 900`）で操作する。

## 記録

- 証拠の名前は `<機能ID>-before` と `<機能ID>-after` にする。
- 通せなかった入口は、試したコマンドと満たせなかった前提を書いて報告する。別の入口を通した結果で代用しない。

## 機能ファイルの形

見出し1つと説明1段落に続けて、`Sub-features`・`How to get to it (user POV)`・`Driving it with cms-verify`・`Gotchas` の4つの H2 をこの順に置く。実装の詳細は書かない。

## 機能

- [記事を探す](find-articles.md)：種別・検索・公開状態での絞り込み、0件の表示
- [記事を作る](create-article.md)：新規作成ダイアログ、slug の検証
- [編集して保存する](edit-and-save.md)：端末への保存、再開、GitHub への保存、プレビュー
- [公開・非公開化・削除](publish.md)：公開前の検証、main への反映
- [破棄と履歴からの復元](discard-and-history.md)：下書きの破棄、版の表示と復元
- [記事情報パネル](article-info.md)：Frontmatter、アウトライン、バックリンク、画像の一覧
- [設定ダイアログ](settings.md)：変換設定と校正ルールの保存、初期値へ戻す
- [画像のアップロード](upload-image.md)：ローカルでは拒否表示まで
