---
description: Read this topic to search, read, create, update, or lint articles, and handle revision conflicts.
---
# Articles

## Article IDs

An article ID is a relative path to a file under the server's managed content. It is never resolved loosely from a title or slug.

- Blog: `blog/<name>.md`
- Product: `product/<name>.md`
- Static page: an existing identifier such as `about.md`

## Search and retrieval

```bash
cms article list --query nix
cms article list --type blog --status draft --limit 20
cms article list --has-draft
cms article get blog/example.md
cms article get blog/example.md --raw
cms article get blog/example.md --main
cms article get blog/example.md --meta-only --json
cms article get blog/example.md --output body.md --json
```

- `list` searches titles, slugs, article IDs, and bodies. Articles that match only in the body come last, and the body itself is not in the output. Filters: `--type` (`blog`, `product`, `page`), `--tag`, and `--status` (`draft`, `published`, `unpublished`). `--limit` ranges from 1 to 100 and defaults to 20. Use `--cursor` to continue.
- `--status draft` means "never published" and includes pages without a working draft. To find articles with a draft in progress, including edits to published ones, use `--has-draft`. If the server is too old to filter, the result is `FILTER_UNSUPPORTED`.
- By default, `get` returns the draft if one exists, otherwise the content on `main`. Add `--main` to explicitly get the content on `main`.
- `--raw` outputs only the body. It cannot be combined with `--json`.
- `--meta-only` leaves out the body and prints the rest (`revision`, `frontmatterRaw`, and so on). Use it when only the revision or Frontmatter is needed.
- `--output <path>` writes only the body to a new file, readable only by the owner (except on Windows, where the folder's permissions apply), and prints the rest plus the absolute path in `output`. The file can be edited and passed to `update --file`. An existing file is never overwritten: the result is `OUTPUT_UNWRITABLE`.
- Only one of `--raw`, `--meta-only`, and `--output` can be specified.
- A retrieval result includes the `revision` used by an update.

To read further results, pass the previous response's `meta.nextCursor` as `--cursor` unchanged. If `nextCursor` is `null`, there are no more results.

```bash
cms article list --limit 2 --json   # note meta.nextCursor
cms article list --limit 2 --cursor <nextCursor> --json
```

In human-readable output, when more results remain, a `続き: --cursor <値>` line follows the count line (in the form `2 / 6 件`).

## Creation

```bash
cms article create --type blog --slug example --title "Example title" --file body.md
cms article create --type product --slug example --stdin < body.md
```

- `--type` (`blog` or `product`) and `--slug` are required. A new static page cannot be created.
- Optional fields are `--title`, `--tag` (repeatable for multiple values), `--description`, `--category`, and `--emoji`. `--category` and `--emoji` are blog-only. `--category` values are `tech`, `idea`, `private`, and `work`.
- Specify the body with `--file` or `--stdin`; both cannot be specified together. Omitting the body is also allowed.
- Only a draft is created. If the same article or slug already exists, nothing is overwritten: the result is `ARTICLE_ALREADY_EXISTS` (409) or `SLUG_ALREADY_USED` (409).

## Update

```bash
cms article update blog/example.md --revision <revision> --title "New title"
cms article update blog/example.md --revision <revision> --clear-tags --file body.md
```

- `--revision` is required: pass the value obtained with `get` or similar before editing. Only the specified fields are updated. Specifying no field to update is a usage error.
- `--title`, `--description`, `--category`, and `--emoji` can be blanked with the corresponding `--clear-*` option. An empty option value does not blank a field. Setting and clearing a field cannot be specified together.
- `--tag` is repeatable and replaces all tags with the specified ones. Use `--clear-tags` to clear all tags.
- `--slug` can be changed only for an article that has never been published.
- Specify the body with `--file` or `--stdin`. If you do not, the body is unchanged. An empty body on update aborts with `EMPTY_BODY`.
- A field the article's type does not have (such as tags on a static page or `category` on a product) is rejected with `VALIDATION_ERROR`.

Fields changeable from the CLI are the body, `title`, `slug`, `tags`, and `description`, plus the blog-only `category` and `emoji`.

## Revisions and conflicts

If the article changed elsewhere between retrieval and update, the update is rejected with `REVISION_CONFLICT` (409).

The CLI never merges automatically, replaces an old revision with the latest value, or forces past a conflict. Keep your local working copy, fetch the latest article, check the difference, and edit again. After a successful save, use the new `revision` in the output for the next update.

A conflict can be reproduced safely with a draft you create yourself. Do not use an existing article; create a new draft with a timestamped slug. Because the same slug cannot be created twice, change the slug when rerunning.

```bash
slug="conflict-example-$(date +%Y%m%d%H%M%S)"
cms article create --type blog --slug "$slug" --title "Conflict example" --file v1.md --json
cms article get "blog/$slug.md" --json    # note the revision (first)
cms article update "blog/$slug.md" --revision <first revision> --file v2.md
cms article update "blog/$slug.md" --revision <first revision> --file v3.md
cms article get "blog/$slug.md" --raw     # confirm v2 is unchanged
cms article get "blog/$slug.md" --json    # fetch the latest body and revision, and check the difference
cms article update "blog/$slug.md" --revision <latest revision> --file v3.md
```

The second update with the old `revision` is rejected with `REVISION_CONFLICT` (exit code 1) and v3 is not saved. Confirm with `--raw` that it was not saved, compare it with the latest content, then apply the change again with the latest `revision`.

A draft created by this procedure cannot be deleted from the CLI. When finished, discard it in the Web UI.

## Body formatting

A body passed with `--file` / `--stdin` is formatted before saving. CRLF is normalized to LF, and spaces are inserted between Japanese text and alphanumerics, exactly as in a manual save on the Web. Zero-width spaces (U+200B) are also removed outside preserved ranges such as code blocks, inline code, URLs, and image paths, while joiners used in emoji (U+200D) are kept. Text inside code spans is not formatted. In a partial update without a body, the body is unchanged.

The file given to `--file` is body-only Markdown, without Frontmatter. A non-UTF-8 body is rejected with `INPUT_UNREADABLE`. The formatted body can be checked in the output of a successful create or update.

## Linting

```bash
cms article lint blog/example.md
cms article lint blog/example.md --main
cms article lint --file body.md
cms article lint --file body.md --formatted
```

- Lints a saved article locally. By default it uses the draft if one exists, otherwise `main`, exactly like `get`. Add `--main` to lint the content on `main`.
- With `--file`, lints an unsaved Markdown file without an article ID. An article ID and `--file` cannot be specified together. The `--file` content is linted as written, without save-time formatting such as CJK spacing.
- Add `--formatted` to apply the save-time formatting first, so the messages match what `update --file` would save. Positions then refer to the formatted text, so columns can differ from the file. The file itself is not changed.
- The body is never sent to the server. Only the settings are fetched with `GET /api/settings` on every run, and the same rules as the Web are used (a non-empty `textlint.rules` is layered over the initial settings, and phrases in `textlint.allow` are left out of the warnings). Settings the CLI does not know are ignored; if `schemaVersion` or the `textlint` settings themselves cannot be read, linting stops with `SETTINGS_UNSUPPORTED`. `cms doctor` tells whether the server has settings this CLI does not know.
- Output is one line per message, in the form `line:column ruleId message`. With no messages it prints `指摘はありません`. With `--json`, `messages` contains `line`, `column`, `ruleId`, and `message`.
- The exit code is 0 even when messages are reported. Nothing is auto-fixed or saved.
- Linting needs the textlint worker and dictionaries placed at install time. If they are not found, the result is `TEXTLINT_UNAVAILABLE`; rerun `pnpm --filter @cms/cli install:local`.

## Operations not available in the CLI

Publishing and unpublishing, deletion, renaming a file, viewing and restoring history, and discarding a draft are done on the Web. Fields that are not create or update options in the CLI (such as author and career fields, or product image fields) cannot be changed from the CLI either. The published state cannot be changed through a generic Frontmatter update.

A successful create or update returns the body, metadata, and revision actually saved. The source local file is not updated automatically.
