// Server-side page-title fetching for pasted URLs (ADR-076). All limits
// below follow the ADR: only public-looking http(s) hosts, manual redirect
// following with the same checks per hop, one overall deadline, and at most
// the first 512 KiB of an HTML response. Every failure answers `null` so
// the editor simply keeps the pasted URL.
import { decodeHTML } from "entities";

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 512 * 1024;
const TIMEOUT_MS = 5_000;
const MAX_TITLE_SOURCE_CHARS = 4096;

const IPV4_LITERAL = /^\d+\.\d+\.\d+\.\d+$/;

/**
 * Whether a URL may be fetched at all (ADR-076): http/https without
 * credentials, on the default port only, and never an IP literal,
 * `localhost`, an internal suffix, or a dotless (single-label) host.
 * DNS results are deliberately not resolved or checked.
 */
function isFetchableUrl(parsed: URL): boolean {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  // The URL parser normalizes the default ports (80/443) to "".
  if (parsed.port !== "") {
    return false;
  }
  // A trailing dot names the same host ("localhost." is localhost).
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "") {
    return false;
  }
  if (host.startsWith("[")) {
    return false;
  }
  if (IPV4_LITERAL.test(host)) {
    return false;
  }
  if (host === "localhost") {
    return false;
  }
  if (
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return false;
  }
  if (!host.includes(".")) {
    return false;
  }
  return true;
}

async function readUpTo(body: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const remaining = limit - total;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        chunks.push(value.subarray(0, remaining));
        total = limit;
      }
      if (total >= limit) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function charsetFromContentType(contentType: string): string | null {
  const match = /;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;]+))/i.exec(contentType);
  const label = match?.[1] ?? match?.[2] ?? match?.[3];
  return label ? label.trim() : null;
}

/** Decodes bytes as Latin-1 so ASCII markup stays readable for prescanning. */
function latin1OfFirst(bytes: Uint8Array, limit: number): string {
  const slice = bytes.subarray(0, Math.min(bytes.length, limit));
  let text = "";
  const step = 8192;
  for (let offset = 0; offset < slice.length; offset += step) {
    text += String.fromCharCode(...slice.subarray(offset, offset + step));
  }
  return text;
}

function charsetFromMeta(bytes: Uint8Array): string | null {
  const head = latin1OfFirst(bytes, 2048);
  for (const tag of head.matchAll(/<meta\b[^>]*>/gi)) {
    const body = tag[0];
    const direct = /\bcharset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>;"']+))/i.exec(body);
    const label = direct?.[1] ?? direct?.[2] ?? direct?.[3];
    if (label) {
      return label.trim();
    }
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(body);
    const contentValue = content?.[1] ?? content?.[2];
    if (contentValue) {
      const fromContent = charsetFromContentType(`; ${contentValue}`);
      if (fromContent) {
        return fromContent;
      }
    }
  }
  return null;
}

function decoderFor(label: string | null): TextDecoder {
  if (label) {
    try {
      return new TextDecoder(label);
    } catch {
      // An encoding the runtime does not know falls back to UTF-8 (ADR-076).
    }
  }
  return new TextDecoder("utf-8");
}

// eslint-disable-next-line no-control-regex -- removing C0/DEL controls is the point (ADR-076).
const NON_WHITESPACE_CONTROLS = /[\u0000-\u0008\u000B\u000E-\u001F\u007F]/g;

const WHITESPACE_CHAR = /\s/;

function matchesTagNeedle(html: string, index: number, needle: string): boolean {
  if (index + needle.length > html.length) {
    return false;
  }
  for (let offset = 0; offset < needle.length; offset += 1) {
    let code = html.charCodeAt(index + offset);
    // ASCII folding only: HTML tag names are ASCII case-insensitive, and
    // lowercasing the whole body could change its length (for example
    // U+0130), which would shift every index taken from the copy.
    if (code >= 65 && code <= 90) {
      code += 32;
    }
    if (code !== needle.charCodeAt(offset)) {
      return false;
    }
  }
  return true;
}

/**
 * Finds a tag needle such as `<title` or `</title` case-insensitively.
 * Resuming `indexOf("<")` from each candidate keeps the scan linear in
 * the body size, unlike a regex that retries from every `<title` when
 * no closing tag follows (quadratic on hostile input).
 */
function findTagStart(html: string, needle: string, from: number): number {
  let index = html.indexOf("<", from);
  while (index !== -1) {
    if (matchesTagNeedle(html, index, needle)) {
      return index;
    }
    index = html.indexOf("<", index + 1);
  }
  return -1;
}

function extractTitle(html: string): string | null {
  let searchFrom = 0;
  while (searchFrom <= html.length) {
    const openStart = findTagStart(html, "<title", searchFrom);
    if (openStart === -1) {
      return null;
    }

    // Only `>`, whitespace, or `/` may follow the tag name, so lookalikes
    // such as `<titlex>` are not title elements.
    const afterOpen = html[openStart + 6];
    if (afterOpen === undefined) {
      return null;
    }
    if (afterOpen !== ">" && afterOpen !== "/" && !WHITESPACE_CHAR.test(afterOpen)) {
      searchFrom = openStart + 6;
      continue;
    }

    const openEnd = html.indexOf(">", openStart + 6);
    if (openEnd === -1) {
      return null;
    }
    const contentStart = openEnd + 1;

    let closeSearchFrom = contentStart;
    while (closeSearchFrom <= html.length) {
      const closeStart = findTagStart(html, "</title", closeSearchFrom);
      if (closeStart === -1) {
        return null;
      }

      let cursor = closeStart + 7;
      while (cursor < html.length && WHITESPACE_CHAR.test(html.charAt(cursor))) {
        cursor += 1;
      }
      if (html.charAt(cursor) === ">") {
        // Bound the tag-stripping and entity-decoding work by real title
        // lengths: a hostile body can pad `<title>` with far more fake
        // markup than any genuine title contains.
        const raw = html.slice(
          contentStart,
          Math.min(closeStart, contentStart + MAX_TITLE_SOURCE_CHARS),
        );
        // Character references follow the HTML rules (full named table, and
        // numeric references such as &#0; or surrogates become U+FFFD);
        // control characters other than whitespace are dropped.
        const text = decodeHTML(raw.replace(/<[^<>]*>/g, "")).replace(NON_WHITESPACE_CONTROLS, "");
        const collapsed = text.replace(/\s+/g, " ").trim();
        return collapsed === "" ? null : collapsed;
      }

      closeSearchFrom = closeStart + 7;
    }
    return null;
  }
  return null;
}

export function createLinkTitleFetcher(
  fetchImpl: typeof fetch,
): (url: string) => Promise<string | null> {
  return async (url: string): Promise<string | null> => {
    try {
      let current: URL;
      try {
        current = new URL(url);
      } catch {
        return null;
      }
      if (!isFetchableUrl(current)) {
        return null;
      }

      // One deadline shared by every hop, so a slow redirect chain cannot
      // stretch the total wait (ADR-076).
      const signal = AbortSignal.timeout(TIMEOUT_MS);

      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const response = await fetchImpl(current.toString(), {
          redirect: "manual",
          signal,
          headers: { accept: "text/html" },
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          if (!location || hop === MAX_REDIRECTS) {
            return null;
          }
          let next: URL;
          try {
            next = new URL(location, current);
          } catch {
            return null;
          }
          if (!isFetchableUrl(next)) {
            return null;
          }
          try {
            await response.body?.cancel();
          } catch {
            // The redirect body is never read; failing to cancel it must
            // not stop the check of the next hop.
          }
          current = next;
          continue;
        }

        if (!response.ok) {
          return null;
        }
        const contentType = response.headers.get("content-type") ?? "";
        const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();
        if (mediaType !== "text/html" && mediaType !== "application/xhtml+xml") {
          return null;
        }
        if (!response.body) {
          return null;
        }

        const bytes = await readUpTo(response.body, MAX_BODY_BYTES);
        const label = charsetFromContentType(contentType) ?? charsetFromMeta(bytes);
        return extractTitle(decoderFor(label).decode(bytes));
      }
      return null;
    } catch {
      return null;
    }
  };
}
