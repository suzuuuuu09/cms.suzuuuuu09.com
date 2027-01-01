import type { ArticleSummary } from "./schemas";

export const PUBLIC_SITE_ORIGIN = "https://suzuuuuu09.com";

// profile.md has no page of its own; the site shows it on the top page.
const FIXED_PAGE_PATHS: Readonly<Record<string, string>> = {
  "about.md": "/about",
  "privacy-policy.md": "/privacy-policy",
};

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

// Fence rules: 0-3 leading spaces, a run of 3+ of one character, and a closing run at least
// as long as the opening one.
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

function nextClosingFenceByLine(lines: SourceLine[]): number[] {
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

function withoutClosedFences(body: string): string {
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

  const closingByLine = nextClosingFenceByLine(lines);

  const parts: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines.at(index);
    if (line === undefined) {
      break;
    }

    const opening = line.hasNewline ? line.fence : null;
    if (opening === null) {
      parts.push(body.slice(line.start, line.hasNewline ? line.end + 1 : line.end));
      index += 1;
      continue;
    }

    const closingIndex = closingByLine.at(index) ?? -1;

    if (closingIndex === -1) {
      parts.push(body.slice(line.start, line.end + 1));
      index += 1;
      continue;
    }

    if (lines.at(closingIndex)?.hasNewline) {
      parts.push("\n");
    }
    index = closingIndex + 1;
  }

  return parts.join("");
}

// A URL quoted in code is shown, not linked, so it is no reference.
function withoutCode(body: string): string {
  return withoutClosedFences(body).replace(INLINE_CODE, "");
}

export function findReferencedPaths(body: string): Set<string> {
  const paths = new Set<string>();

  for (const match of withoutCode(body).matchAll(REFERENCE_PATTERN)) {
    const [, collection, slug, fixedPage] = match;
    paths.add(collection && slug ? `/${collection}/${normalizeSlug(slug)}` : `/${fixedPage}`);
  }

  return paths;
}
