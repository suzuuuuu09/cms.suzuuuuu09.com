import type { ArticleSummary } from "./schemas";

export const PUBLIC_SITE_ORIGIN = "https://suzuuuuu09.com";

// profile.md has no page of its own; the site shows it on the top page.
const FIXED_PAGE_PATHS: Readonly<Record<string, string>> = {
  "about.md": "/about",
  "privacy-policy.md": "/privacy-policy",
};

/** The path the public site serves the article at, or null if it has none. */
export function publicPathOf(article: Pick<ArticleSummary, "id" | "type" | "slug">): string | null {
  if (article.type === "page") {
    return FIXED_PAGE_PATHS[article.id] ?? null;
  }
  return `/${article.type}/${normalizeSlug(article.slug)}`;
}

// Same normalization the site's duplicate-slug check uses, so `/blog/My%2DPost`
// and `/blog/my-post` count as the same article.
function normalizeSlug(slug: string): string {
  const trimmed = slug.trim().replace(/^\/+/, "");
  try {
    return decodeURIComponent(trimmed).toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

const FIXED_PAGE_PATTERN = Object.values(FIXED_PAGE_PATHS)
  .map((path) => path.slice(1))
  .join("|");

/*
 * Articles point at each other with the full URL on its own line (shown as a
 * link card), a Markdown link to the full URL or the bare path, or a WikiLink
 * to the path. A bare path only counts after `(`, `[[`, `|`, `<`, a quote or
 * whitespace, so `example.com/blog/x` and `/blog/x` inside inline code do not.
 * Slugs are lowercase ASCII words and hyphens (percent-encoded at most), so a
 * `。`, `）` or sentence-ending `.` right after one ends it.
 */
const REFERENCE_PATTERN = new RegExp(
  String.raw`(?:https?:\/\/(?:www\.)?suzuuuuu09\.com|(?<=^|[\s(<"'[|]))` +
    String.raw`\/(?:(blog|product)\/([\w%-]+)|(${FIXED_PAGE_PATTERN}))\/?(?![\w%/-])`,
  "gm",
);

const INLINE_CODE = /`[^`\n]+`/g;

interface FenceRun {
  character: "`" | "~";
  length: number;
}

interface SourceLine {
  start: number;
  end: number;
  hasNewline: boolean;
  fence: FenceRun | null;
}

// The previous FENCED_CODE expression rescanned the whole body for every
// unclosed fence, which is quadratic on fence-heavy input. Parsing each
// line's fence run once keeps the same opening and closing rules (0-3
// leading spaces, a run of 3+ of one character, and a closing run at least
// as long as the opening one) while staying linear in the input size.
// formatting.ts's fence detection is not reused: it rejects backticks in a
// backtick fence's info string, requires a whitespace-only line after the
// closing run, and treats an unclosed fence as code through end of body,
// all of which differ from the rules here.
function fenceRunAt(body: string, line: Pick<SourceLine, "start" | "end">): FenceRun | null {
  let index = line.start;
  let spaces = 0;
  while (index < line.end && body[index] === " ") {
    index += 1;
    spaces += 1;
  }
  if (spaces > 3 || index >= line.end) {
    return null;
  }

  const character = body[index];
  if (character !== "`" && character !== "~") {
    return null;
  }

  let runEnd = index;
  while (runEnd < line.end && body[runEnd] === character) {
    runEnd += 1;
  }

  const length = runEnd - index;
  return length >= 3 ? { character, length } : null;
}

// For each fence line, the next line to its right whose fence run uses the
// same character and is at least as long. Scanning right to left while
// popping runs shorter than the current one off each character's stack
// gives every line its answer with each run pushed and popped at most
// once, so unclosed openers never rescan the lines after them.
function closingLineByIndex(lines: SourceLine[]): number[] {
  const closingByLine = lines.map(() => -1);
  const stacks: Record<FenceRun["character"], Array<{ index: number; length: number }>> = {
    "`": [],
    "~": [],
  };

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const fence = lines.at(index)?.fence ?? null;
    if (fence === null) {
      continue;
    }

    const stack = stacks[fence.character];
    while (stack.length > 0) {
      const candidate = stack.at(-1);
      if (candidate === undefined || candidate.length >= fence.length) {
        break;
      }
      stack.pop();
    }
    closingByLine[index] = stack.at(-1)?.index ?? -1;
    stack.push({ index, length: fence.length });
  }

  return closingByLine;
}

function withoutFencedCode(body: string): string {
  const lines: SourceLine[] = [];
  let lineStart = 0;
  while (lineStart < body.length) {
    const newlineIndex = body.indexOf("\n", lineStart);
    const line: SourceLine = {
      start: lineStart,
      end: newlineIndex === -1 ? body.length : newlineIndex,
      hasNewline: newlineIndex !== -1,
      fence: null,
    };
    line.fence = fenceRunAt(body, line);
    lines.push(line);

    if (newlineIndex === -1) {
      break;
    }
    lineStart = newlineIndex + 1;
  }

  const closingByLine = closingLineByIndex(lines);

  const parts: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines.at(index);
    if (line === undefined) {
      break;
    }

    // An opening fence needs a terminating newline, as the old expression
    // required `\n` after the opening line; a closing fence does not.
    const opening = line.hasNewline ? line.fence : null;
    if (opening === null) {
      parts.push(body.slice(line.start, line.hasNewline ? line.end + 1 : line.end));
      index += 1;
      continue;
    }

    const closingIndex = closingByLine.at(index) ?? -1;

    if (closingIndex === -1) {
      // An unclosed fence matched nothing before, so its line stays as
      // text and scanning resumes at the next line, where a later pair of
      // fences can still enclose code.
      parts.push(body.slice(line.start, line.end + 1));
      index += 1;
      continue;
    }

    // The old expression ended its match before the closing line's
    // newline, so that newline stays in the output.
    if (lines.at(closingIndex)?.hasNewline) {
      parts.push("\n");
    }
    index = closingIndex + 1;
  }

  return parts.join("");
}

// A URL quoted in code is shown, not linked, so it is no reference.
function withoutCode(body: string): string {
  return withoutFencedCode(body).replace(INLINE_CODE, "");
}

export function findReferencedPaths(body: string): Set<string> {
  const paths = new Set<string>();

  for (const match of withoutCode(body).matchAll(REFERENCE_PATTERN)) {
    const [, collection, slug, fixedPage] = match;
    paths.add(collection && slug ? `/${collection}/${normalizeSlug(slug)}` : `/${fixedPage}`);
  }

  return paths;
}
