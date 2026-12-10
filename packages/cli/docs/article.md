# 記事

## 記事ID

記事IDはサーバー上の管理対象内にあるファイルの相対パスです。タイトルや slug から曖昧に解決することはありません。

- ブログ：`blog/<name>.md`
- 作品：`product/<name>.md`
- 固定ページ：`about.md` のような既存の識別子

## 検索と取得

```bash
cms article list --query nix
cms article list --type blog --status draft --limit 20
cms article get blog/example.md
cms article get blog/example.md --raw
cms article get blog/example.md --main
```

- `list` はタイトル・slug・記事IDを検索します（本文は対象外）。絞り込みには `--type`（`blog`、`product`、`page`）、`--tag`、`--status`（`draft`、`published`、`unpublished`）が使えます。`--limit` は 1〜100 で、既定は 20 件です。続きは `--cursor` で指定します。
- `get` の既定は、下書きがあれば下書き、なければ `main` の内容です。`--main` を付けると `main` の内容を明示的に取得します。
- `--raw` は本文だけを出力します。`--json` とは併用できません。
- 取得結果には、更新時に使う `revision` が含まれます。

## 作成

```bash
cms article create --type blog --slug example --title "題名" --file body.md
cms article create --type product --slug example --stdin < body.md
```

- `--type` は `blog` か `product` が必須で、`--slug` も必須です。固定ページを新規作成することはできません。
- 任意の項目は `--title`、`--tag`（繰り返して複数指定できます）、`--description`、`--category`、`--emoji` です。`--category` と `--emoji` はブログだけに使えます。`--category` の値は `tech`、`idea`、`private`、`work` です。
- 本文は `--file` か `--stdin` で指定します。両者は同時に指定できません。本文を指定しないこともできます。
- 作成されるのは下書きだけです。同じ記事や slug が既にある場合は上書きされず、`ARTICLE_ALREADY_EXISTS`（409）か `SLUG_ALREADY_USED`（409）になります。

## 更新

```bash
cms article update blog/example.md --revision <revision> --title "新しい題名"
cms article update blog/example.md --revision <revision> --clear-tags --file body.md
```

- `--revision` は必須で、編集前に `get` 等で取得した値を渡します。指定した項目だけを更新します。更新する項目がない場合は使い方の誤りになります。
- `--title`、`--description`、`--category`、`--emoji` は、対応する `--clear-*` で空欄にできます。空のオプション値では空欄にできません。設定と消去を同時には指定できません。
- `--tag` は繰り返し指定でき、指定したタグで全体を置き換えます。全消去は `--clear-tags` です。
- `--slug` は、公開したことがない記事だけ変更できます。
- 本文は `--file` か `--stdin` で指定します。指定しなければ本文は変わりません。更新時に本文が空だと `EMPTY_BODY` で中止します。
- 記事の種別にない項目（固定ページのタグ、作品の `category` など）は `VALIDATION_ERROR` で拒否されます。

CLI で変えられる項目は、本文、title、slug、tags、description と、ブログの category・emoji です。

## リビジョンと競合

取得と更新の間にほかの場所で記事が変わると、更新は `REVISION_CONFLICT`（409）で拒否されます。

CLI は自動でマージしたり、古いリビジョンを最新の値に置き換えたり、競合を強制的に回避したりしません。ローカルの作業コピーを保持し、最新の記事を取得して差分を確認し、再編集してください。保存に成功したら、出力された新しい `revision` を次の更新に使います。

## 本文の整形

`--file` / `--stdin` で渡した本文は、保存前に整形されます。CRLF は LF にそろえられ、日本語と英数字の間には Web の手動保存と同じスペースが入ります。コードスパンの中は整形されません。本文を指定しない部分更新では本文は変わりません。

`--file` に指定するファイルは Frontmatter を含まない本文の Markdown です。UTF-8 でない本文は `INPUT_UNREADABLE` で拒否されます。整形後の本文は、作成・更新の成功時の出力で確認できます。

## CLI でできない操作

公開・非公開化、削除、ファイル名の変更（改名）、履歴の閲覧・復元、下書きの破棄は Web で行います。CLI の作成・更新オプションにない項目（author や career の項目、作品の画像項目など）も CLI では変更できません。公開状態などを Frontmatter の汎用更新で変えることもできません。

作成・更新に成功すると、実際に保存された本文・メタデータ・リビジョンが返されます。入力元のローカルファイルは自動で更新されません。
