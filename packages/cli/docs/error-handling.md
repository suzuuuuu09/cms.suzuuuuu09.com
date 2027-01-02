---
description: Read this topic to interpret exit codes, error output, and error codes, or to check whether a write was saved.
---
# Error handling

## Exit codes

- `0`: success. `--help` and `cms docs` also count as success.
- `1`: execution failed. This covers network, authentication, API-side rejection, unreadable input, and similar failures.
- `2`: usage error. This covers unknown commands and options, missing required values, mutually exclusive options specified together, empty option values, and similar mistakes.

## Output destinations and formats

Normal output goes to stdout; errors and diagnostics go to stderr.

With `--json`, success prints `{"data": ...}` to stdout (with `meta` added where needed, such as lists), and failure prints one line of JSON to stderr:

```json
{"error":{"code":"...","message":"...","hint":"...","details":...}}
```

`hint` and `details` are included only when they have a value.

Without `--json`, an error prints a `code: message` line, followed by the `hint` and `details` on the next lines when present.

A usage error has code `USAGE_ERROR`, and its hint is `` `cms --help` で使い方を、`cms docs list` で詳細を確認してください。``.

`--debug` prints the HTTP method, destination, path, status code, elapsed time, and attempt count to stderr. It never includes the token, authorization header, cookies, body, or search terms.

`--timeout` is the deadline for the whole request, defaulting to 30 seconds. Change it in seconds. For `auth login` it also bounds the browser-approval wait, with its own default of 300 seconds, so pass a longer value such as `--timeout 600` when approval may take longer.

## Checking the environment

`cms doctor` checks Node.js, Bun (needed only for image upload), `cloudflared`, the textlint files, the login and API compatibility, and whether this CLI can read and knows every setting on the server. It cannot tell that the CLI is outdated in any other way, such as older bundled linting rules. Each line is `OK` or `NG`, the check name, and a detail, with a hint on the next line when there is one. With `--json`, `data` has `ok`, `version`, and `checks` (`name`, `ok`, `detail`, `hint`).

The exit code is 0 even when a check fails, so read `ok`.

## Common error codes and remedies

- `USAGE_ERROR` (exit code 2): check the message with `cms --help` and `cms docs show <topic>`, then fix the arguments.
- `AUTH_REQUIRED`: run `cms auth login` and have the user approve it in a browser. See `cms docs show authentication` for details.
- `AUTH_FAILED` / `CLOUDFLARED_NOT_FOUND`: check the `cloudflared` installation and `PATH`, the connection, and `CMS_API_URL`.
- `REVISION_CONFLICT` (409): fetch the latest article, check the difference, and edit again. See `cms docs show article`.
- `ARTICLE_ALREADY_EXISTS` / `SLUG_ALREADY_USED` (409): a collision at creation time. Use a different slug, or open the existing article.
- `NOT_FOUND`: the target article was not found. Check the article ID.
- `INVALID_ARTICLE_ID`: the article ID format is wrong. Check for a form such as `blog/<name>.md`, `product/<name>.md`, or `about.md`.
- `VALIDATION_ERROR`: a specified field or value does not fit the article type or rules. Check the message.
- `INVALID_FRONTMATTER`: the Frontmatter cannot be saved. Check the fields and messages in `details.issues`.
- `FORBIDDEN_FOR_CLI` (403): the CLI permission does not allow this operation. Publishing, deletion, renaming, history, and similar operations are done on the Web.
- `EMPTY_BODY`: aborted because the body on update was empty. Check the input. Emptying a body is done on the Web.
- `INPUT_UNREADABLE`: the body or image file could not be read. Check the file location and, for a body, that it is UTF-8.
- `FILTER_UNSUPPORTED`: the server does not support `--has-draft` yet. Retry after the CMS is deployed.
- `OUTPUT_UNWRITABLE`: the body could not be written to `--output`. An existing file is never overwritten; give a new file name in a writable directory.
- `UPSTREAM_UNAVAILABLE` (503): the draft storage or GitHub is unavailable, or the article is still being published or deleted. Wait a few minutes, get the article again, then redo the write if it was not saved.
- `PAYLOAD_TOO_LARGE`: from `article create` or `article update`, the server rejected the article because it exceeds 500 KB (500,000 UTF-8 bytes, Frontmatter and body together), the limit when drafts are stored in D1, as in production; shorten or split it. From `image upload`, the image is too large. See `cms docs show image`.
- `BUN_REQUIRED` / `IMAGE_UNREADABLE` / `SETTINGS_UNSUPPORTED`: image upload errors. See `cms docs show image`.
- `TEXTLINT_UNAVAILABLE` / `TEXTLINT_FAILED`: the textlint worker for linting was not found, or linting failed. Rerun `pnpm --filter @cms/cli install:local`. See `cms docs show article`.
- `NETWORK_ERROR` / `TIMEOUT`: check the connection, and that `CMS_API_URL` is correct.
- `UNEXPECTED_RESPONSE`: the API response was malformed. For a write, the result may be unknown (saved or not). See "Retries and checking results" below.
- `INCOMPATIBLE_API_VERSION`: the CLI and API are no longer compatible. Update the CLI (`pnpm --filter @cms/cli install:local`).
- `INTERNAL_ERROR`: an unexpected error on the CLI side. Check the message.

## Retries and checking results

Reads are retried automatically up to 3 attempts in total (including the first) after a transient network failure. Writes are never resent automatically.

If a write's result becomes unknown, check first, and redo it only if needed:

- Article creation and update: use `cms article get <id>` to check whether the intended change was saved. If it was not, redo the operation after checking.
- Image upload: rerun the same operation with the `--idempotency-key` shown in the error, so the image is not stored twice. See `cms docs show image`.

Because writes are not resent automatically, blindly repeating a write after a timeout or network failure can save something unintended. When the result is unknown, always check first.
