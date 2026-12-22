---
description: Read this topic to upload an image, understand conversion, or retry an upload safely.
---
# Images

## Upload

```bash
cms image upload photo.png --article blog/example.md
cms image upload photo.png --article blog/example.md --idempotency-key <key>
```

- `--article` is required and gives the destination article ID.
- Only a single local file is accepted. URLs and standard input are not read.
- The image is saved as a private asset, and on success the Markdown reference (`![[filename]]`), storage key, idempotency key, and `converted` (whether it was converted) are output. No public URL is issued.

## Bun is required

The other CLI commands run on Node.js, but image conversion needs Bun. `cms image upload --help` and argument errors are handled on Node.js without Bun; only a validated upload is restarted with `bun` when started under Node.js. If `bun` is not found, it stops with `BUN_REQUIRED`. Install Bun, or run the CLI with `bun`.

## Conversion

Conversion uses the image settings stored on the server, fetched on every run. If the settings format is not supported, it stops with `SETTINGS_UNSUPPORTED` and never falls back to converting with defaults. In that case, update the CLI following the hint.

The rules are the same as the Web's:

- A WebP whose long edge is at or below the configured limit is sent without re-encoding, after its EXIF and XMP (place, time, and so on) are removed.
- Otherwise, the long edge is shrunk to the configured limit (never enlarged) and converted to WebP at the configured quality.
- If `allowLargerOutput` is `false` and converting the original WebP would make it larger, the original is sent, also without its EXIF and XMP.
- If EXIF may rotate a WebP, or its container cannot be read, the converted image is always sent.
- JPEG EXIF orientation is applied by the `Bun.Image` default.
- If the converted image exceeds 10 MB, it is not sent: `PAYLOAD_TOO_LARGE`.

An unreadable image file gives `INPUT_UNREADABLE`, and an unsupported image gives `IMAGE_UNREADABLE`.

## Idempotency keys and retries

If the idempotency key is omitted, a UUID is generated for each run. When the result of the request is unknown (`TIMEOUT`, `NETWORK_ERROR`, `UNEXPECTED_RESPONSE`, and so on), rerun it with the same `--idempotency-key` shown in the error.

Rerunning the same operation with the same key returns the existing result, without storing the image twice. Use a key only for the same image and article operation; using it for different input gives `ASSET_CONFLICT` (409).

The CLI never resends a write automatically. The user reruns it explicitly when the result is unknown.
