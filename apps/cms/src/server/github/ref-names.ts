// Draft and history ref names, and the lifecycle that tells drafts apart (ADR-055).
//
// This module imports nothing so that the PoC script (scripts/poc) can load it
// with Node's type stripping and exercise the exact names the API will use.

export const ZERO_OID = "0".repeat(40);

export const LIFECYCLE_TRAILER = "CMS-Lifecycle";
export const RENAMED_FROM_TRAILER = "CMS-Renamed-From";
export const RESTORED_FROM_TRAILER = "CMS-Restored-From";

const DRAFT_REF_PREFIX = "refs/heads/draft/";
export const HISTORY_REF_PREFIX = "refs/history/";

// Characters git never accepts in a ref name, plus `%` so that decoding is unambiguous.
const ALWAYS_ESCAPED = new Set([" ", "~", "^", ":", "?", "*", "[", "\\", "%"]);

function escapeChar(char: string): string {
  // Only ASCII is ever escaped, so one byte per character is enough.
  return `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
}

function isControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return code <= 0x1f || code === 0x7f;
}

function encodeComponent(component: string, isLast: boolean): string {
  const chars = [...component];
  const lockDotIndex = component.endsWith(".lock") ? chars.length - 5 : -1;
  let out = "";

  for (const [index, char] of chars.entries()) {
    const breaksRefFormat =
      (char === "." &&
        (index === 0 ||
          out.endsWith(".") ||
          index === lockDotIndex ||
          (isLast && index === chars.length - 1))) ||
      (char === "@" && chars[index + 1] === "{");

    out += ALWAYS_ESCAPED.has(char) || isControl(char) || breaksRefFormat ? escapeChar(char) : char;
  }

  return out;
}

/**
 * Turns an article ID into the part of a ref name that identifies it. Non-ASCII
 * stays as UTF-8 so names remain readable; only what `git check-ref-format`
 * rejects, and `%` itself, become `%XX`. Reversible by {@link decodeArticleIdFromRef}.
 */
export function encodeArticleIdForRef(articleId: string): string {
  const components = articleId.split("/");
  return components
    .map((component, index) => encodeComponent(component, index === components.length - 1))
    .join("/");
}

export function decodeArticleIdFromRef(encoded: string): string {
  return encoded.replace(/%([0-9A-F]{2})/g, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

export function draftRefName(articleId: string): string {
  return `${DRAFT_REF_PREFIX}${encodeArticleIdForRef(articleId)}`;
}

/** Prefix that lists every lifecycle of one article; the trailing `/` keeps `a.md` from matching `a.md2`. */
export function historyRefPrefix(articleId: string): string {
  return `${HISTORY_REF_PREFIX}${encodeArticleIdForRef(articleId)}/`;
}

export function historyRefName(articleId: string, lifecycleId: string): string {
  return `${historyRefPrefix(articleId)}${lifecycleId}`;
}

const LIFECYCLE_ID_RE = /^\d{8}T\d{6}Z-[a-z0-9]{6}$/;
const RANDOM_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function isLifecycleId(value: string): boolean {
  return LIFECYCLE_ID_RE.test(value);
}

/**
 * `<UTC YYYYMMDDTHHMMSSZ>-<6 random chars>`. Sorting the IDs sorts lifecycles by
 * time. Not the commit OID: two drafts made from the same main in the same
 * second would share it.
 */
export function createLifecycleId(now: Date = new Date()): string {
  const timestamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");

  // Modulo bias over 256 is irrelevant here: the suffix only separates IDs within one second.
  const random = [...crypto.getRandomValues(new Uint8Array(6))]
    .map((byte) => RANDOM_ALPHABET[byte % RANDOM_ALPHABET.length])
    .join("");

  return `${timestamp}-${random}`;
}

/**
 * The value of `key` in a commit message's trailer block (its last paragraph),
 * or `null`. A matching line elsewhere in the body is prose, not a trailer.
 */
export function trailerOf(commitMessage: string, key: string): string | null {
  const paragraphs = commitMessage.trimEnd().split(/\n\s*\n/);
  if (paragraphs.length < 2) {
    return null;
  }

  const prefix = `${key}: `;
  const line = paragraphs
    .at(-1)
    ?.split("\n")
    .find((candidate) => candidate.startsWith(prefix));
  return line?.slice(prefix.length) ?? null;
}

export function lifecycleIdOf(commitMessage: string): string | null {
  const id = trailerOf(commitMessage, LIFECYCLE_TRAILER);
  return id !== null && isLifecycleId(id) ? id : null;
}

/** `20261206T093000Z-abc123` → `2026-12-06T09:30:00.000Z`. */
export function lifecycleStartedAt(lifecycleId: string): string {
  const [, y, mo, d, h, mi, sec] =
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(lifecycleId) ?? [];
  return `${y}-${mo}-${d}T${h}:${mi}:${sec}.000Z`;
}

/** Splits `refs/history/<encoded ID>/<lifecycle ID>`; `null` for anything else. */
export function parseHistoryRefName(
  name: string,
): { articleId: string; lifecycleId: string } | null {
  if (!name.startsWith(HISTORY_REF_PREFIX)) {
    return null;
  }

  const rest = name.slice(HISTORY_REF_PREFIX.length);
  const slash = rest.lastIndexOf("/");
  const lifecycleId = rest.slice(slash + 1);
  if (slash === -1 || !isLifecycleId(lifecycleId)) {
    return null;
  }
  return { articleId: decodeArticleIdFromRef(rest.slice(0, slash)), lifecycleId };
}

/** Message of the empty commit that opens a lifecycle, so that its OID differs from every other lifecycle's. */
export function lifecycleCommitMessage(
  articleId: string,
  lifecycleId: string,
  renamedFrom?: string,
): string {
  const trailers = [`${LIFECYCLE_TRAILER}: ${lifecycleId}`];
  if (renamedFrom !== undefined) {
    trailers.push(`${RENAMED_FROM_TRAILER}: ${renamedFrom}`);
  }

  return `Start draft of ${articleId}\n\n${trailers.join("\n")}\n`;
}
