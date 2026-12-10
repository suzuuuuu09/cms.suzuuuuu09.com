// Rule semantics adapted from Obsidian Linter 1.35.0 (MIT), `space-between-chinese-japanese-or-korean-and-english-or-numbers`.

export type TextEdit = { from: number; to: number; insert: string };

const CJK_PATTERN = /[\p{sc=Han}\p{sc=Katakana}\p{sc=Hiragana}\p{sc=Hangul}]/u;
const ASCII_WORD_PATTERN = /^[A-Za-z0-9]$/;
const HTML_TAG_PATTERN = /<\/?[A-Za-z][^<>]*>|<![A-Za-z][^<>]*>|<\?[^<>]*\?>/y;
const BARE_URL_PATTERN = /https?:\/\/\S+/y;
const DEFINITION_PATTERN = /\[([^\]\n]+)\]:/y;

// Symbols that may follow a CJK character directly, and symbols that may precede one directly.
const AFTER_CJK = new Set("-+'\"([¥$");
const BEFORE_CJK = new Set("-+;:'\"°%$)]");

const ASCII_PUNCTUATION = new Set(`!"#$%&'()*+,-./:;<=>?@[\\]^_\`{|}~`);

type ProtectedKind =
  | "fencedCode"
  | "inlineCode"
  | "displayMath"
  | "inlineMath"
  | "html"
  | "link"
  | "image"
  | "wikiLink"
  | "wikiEmbed"
  | "footnote"
  | "tag"
  | "url"
  | "definition";

type ProtectedRange = { start: number; end: number; kind: ProtectedKind };

// Inline code, inline math, Markdown links, and wiki links still get one
// surrounding space next to CJK text; images and embeds do not.
const EXCEPTION_KINDS = new Set<ProtectedKind>(["inlineCode", "inlineMath", "link", "wikiLink"]);

function charAt(body: string, index: number): string {
  const codePoint = body.codePointAt(index);
  return codePoint === undefined ? "" : String.fromCodePoint(codePoint);
}

function isCjk(character: string): boolean {
  return CJK_PATTERN.test(character);
}

function isAsciiWord(character: string): boolean {
  return ASCII_WORD_PATTERN.test(character);
}

function overlapsProtected(ranges: ProtectedRange[], start: number, end: number): boolean {
  return ranges.some((range) => start < range.end && range.start < end);
}

function runLength(body: string, start: number, character: string): number {
  let length = 0;
  while (body[start + length] === character) {
    length += 1;
  }
  return length;
}

function fencedCodeRange(body: string, pos: number): ProtectedRange | null {
  const lineStart = body.lastIndexOf("\n", pos - 1) + 1;
  if (!/^ {0,3}$/.test(body.slice(lineStart, pos))) {
    return null;
  }

  const fenceCharacter = body[pos];
  if (fenceCharacter !== "`" && fenceCharacter !== "~") {
    return null;
  }
  const fenceLength = runLength(body, pos, fenceCharacter);
  if (fenceLength < 3) {
    return null;
  }

  const openingLineEndIndex = body.indexOf("\n", pos);
  const openingLineEnd = openingLineEndIndex === -1 ? body.length : openingLineEndIndex;
  // A backtick fence whose info string contains a backtick is an inline code span instead.
  if (fenceCharacter === "`" && body.slice(pos + fenceLength, openingLineEnd).includes("`")) {
    return null;
  }

  let cursor = openingLineEndIndex;
  while (cursor !== -1 && cursor < body.length) {
    const currentLineStart = cursor + 1;
    const currentLineEndIndex = body.indexOf("\n", currentLineStart);
    const currentLineEnd = currentLineEndIndex === -1 ? body.length : currentLineEndIndex;

    let i = currentLineStart;
    let indent = 0;
    while (body[i] === " " && indent <= 3) {
      i += 1;
      indent += 1;
    }
    if (indent <= 3 && body[i] === fenceCharacter) {
      const closingLength = runLength(body, i, fenceCharacter);
      const rest = body.slice(i + closingLength, currentLineEnd);
      if (closingLength >= fenceLength && /^[ \t]*$/.test(rest)) {
        return { start: lineStart, end: currentLineEnd, kind: "fencedCode" };
      }
    }

    if (currentLineEndIndex === -1) {
      break;
    }
    cursor = currentLineEndIndex;
  }

  return { start: lineStart, end: body.length, kind: "fencedCode" };
}

function inlineCodeEnd(body: string, pos: number): number | null {
  const openingLength = runLength(body, pos, "`");
  let i = pos + openingLength;
  while (i < body.length) {
    if (body[i] !== "`") {
      i += 1;
      continue;
    }
    const closingLength = runLength(body, i, "`");
    if (closingLength === openingLength) {
      return i + closingLength;
    }
    i += closingLength;
  }
  return null;
}

function inlineMathEnd(body: string, pos: number): number | null {
  const opening = body[pos + 1];
  if (opening === undefined || /\s/.test(opening)) {
    return null;
  }

  for (let i = pos + 1; i < body.length; i += 1) {
    if (body[i] === "\\") {
      i += 1;
      continue;
    }
    if (body[i] === "\n") {
      return null;
    }
    if (body[i] !== "$" || i === pos + 1) {
      continue;
    }
    // A closing `$` preceded by a space, or followed by a digit, belongs to
    // plain currency text rather than a math span.
    if (/\s/.test(body[i - 1] ?? "") || /[0-9]/.test(body[i + 1] ?? "")) {
      continue;
    }
    return i + 1;
  }
  return null;
}

function wikiRange(body: string, pos: number, kind: ProtectedKind): ProtectedRange | null {
  const prefixLength = kind === "wikiEmbed" ? 3 : 2;
  const closing = body.indexOf("]]", pos + prefixLength);
  if (closing === -1 || body.slice(pos + prefixLength, closing).includes("\n")) {
    return null;
  }
  return { start: pos, end: closing + 2, kind };
}

function footnoteEnd(body: string, pos: number): number | null {
  const closing = body.indexOf("]", pos + 2);
  if (closing === -1) {
    return null;
  }
  const label = body.slice(pos + 2, closing);
  if (label === "" || /[\s[\]]/.test(label)) {
    return null;
  }
  return closing + 1;
}

function normalizeLinkLabel(label: string): string {
  return label.trim().replace(/\s+/gu, " ").toLowerCase();
}

function findClosingBracket(body: string, contentStart: number): number {
  let depth = 1;
  let i = contentStart;
  while (i < body.length) {
    const character = body[i];
    if (character === "\\") {
      i += 2;
      continue;
    }
    if (character === "`") {
      const codeEnd = inlineCodeEnd(body, i);
      if (codeEnd !== null) {
        i = codeEnd;
        continue;
      }
    }
    if (character === "[") {
      depth += 1;
    } else if (character === "]") {
      depth -= 1;
      if (depth === 0) {
        break;
      }
    }
    i += 1;
  }
  return i < body.length ? i : -1;
}

function inlineDestinationEnd(body: string, openParen: number): number | null {
  let parenDepth = 1;
  let j = openParen + 1;
  while (j < body.length) {
    const character = body[j];
    if (character === "\\") {
      j += 2;
      continue;
    }
    if (character === "<") {
      const closing = body.indexOf(">", j + 1);
      if (closing !== -1) {
        j = closing + 1;
        continue;
      }
    }
    if (character === '"' && (body[j - 1] === " " || body[j - 1] === "(")) {
      const closing = body.indexOf('"', j + 1);
      if (closing !== -1) {
        j = closing + 1;
        continue;
      }
    }
    if (character === "(") {
      parenDepth += 1;
    } else if (character === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        return j + 1;
      }
    }
    j += 1;
  }
  return null;
}

function linkEnd(
  body: string,
  pos: number,
  isImage: boolean,
  definitionLabels: ReadonlySet<string>,
): number | null {
  const contentStart = pos + (isImage ? 2 : 1);
  const bracketClose = findClosingBracket(body, contentStart);
  if (bracketClose === -1) {
    return null;
  }

  const following = body[bracketClose + 1];
  if (following === "(") {
    return inlineDestinationEnd(body, bracketClose + 1);
  }
  if (following === "[") {
    // Full and collapsed references are link nodes even when their label
    // has no definition, so they are always protected.
    const labelClose = findClosingBracket(body, bracketClose + 2);
    return labelClose === -1 ? null : labelClose + 1;
  }

  // A shortcut reference is plain text unless a definition for its label exists.
  const normalized = normalizeLinkLabel(body.slice(contentStart, bracketClose));
  return normalized !== "" && definitionLabels.has(normalized) ? bracketClose + 1 : null;
}

function definitionRange(
  body: string,
  pos: number,
  foundDefinitionLabels: Set<string> | null,
): ProtectedRange | null {
  const lineStart = body.lastIndexOf("\n", pos - 1) + 1;
  if (!/^ {0,3}$/.test(body.slice(lineStart, pos))) {
    return null;
  }

  DEFINITION_PATTERN.lastIndex = pos;
  const match = DEFINITION_PATTERN.exec(body);
  if (match === null || match.index !== pos) {
    return null;
  }

  // Footnote definitions (`[^label]: ...`) are not link definitions.
  const label = match[1] ?? "";
  if (!label.startsWith("^")) {
    const normalized = normalizeLinkLabel(label);
    if (normalized !== "") {
      foundDefinitionLabels?.add(normalized);
    }
  }

  const lineEndIndex = body.indexOf("\n", pos);
  return {
    start: lineStart,
    end: lineEndIndex === -1 ? body.length : lineEndIndex,
    kind: "definition",
  };
}

function tagEnd(body: string, pos: number): number | null {
  if (pos > 0 && !/\s/.test(body[pos - 1] ?? "")) {
    return null;
  }
  const first = charAt(body, pos + 1);
  if (first === "" || first === "#" || /\s/.test(first)) {
    return null;
  }

  let i = pos + 1;
  while (i < body.length) {
    const character = charAt(body, i);
    if (character === "#" || /\s/.test(character)) {
      break;
    }
    i += character.length;
  }
  return i;
}

function scanProtectedRanges(
  body: string,
  definitionLabels: ReadonlySet<string>,
  foundDefinitionLabels: Set<string> | null,
): ProtectedRange[] {
  const ranges: ProtectedRange[] = [];
  let pos = 0;

  while (pos < body.length) {
    // An escaped punctuation character is plain text, not a construct opener.
    if (body[pos] === "\\" && ASCII_PUNCTUATION.has(body[pos + 1] ?? "")) {
      pos += 2;
      continue;
    }

    let range: ProtectedRange | null = null;
    let advance = charAt(body, pos).length;

    if (body.startsWith("<!--", pos)) {
      const closing = body.indexOf("-->", pos + 4);
      range = { start: pos, end: closing === -1 ? body.length : closing + 3, kind: "html" };
    } else if (body[pos] === "`" || body[pos] === "~") {
      range = fencedCodeRange(body, pos);
      if (range === null && body[pos] === "`") {
        const end = inlineCodeEnd(body, pos);
        if (end !== null) {
          range = { start: pos, end, kind: "inlineCode" };
        } else {
          advance = runLength(body, pos, "`");
        }
      } else if (range === null) {
        advance = runLength(body, pos, body[pos] ?? "");
      }
    } else if (body.startsWith("$$", pos)) {
      const closing = body.indexOf("$$", pos + 2);
      if (closing !== -1) {
        range = { start: pos, end: closing + 2, kind: "displayMath" };
      } else {
        advance = 2;
      }
    } else if (body[pos] === "$") {
      const end = inlineMathEnd(body, pos);
      if (end !== null) {
        range = { start: pos, end, kind: "inlineMath" };
      }
    } else if (body.startsWith("![[", pos)) {
      range = wikiRange(body, pos, "wikiEmbed");
      if (range === null) {
        advance = 3;
      }
    } else if (body.startsWith("[[", pos)) {
      range = wikiRange(body, pos, "wikiLink");
      if (range === null) {
        advance = 2;
      }
    } else if (body.startsWith("![", pos)) {
      const end = linkEnd(body, pos, true, definitionLabels);
      if (end !== null) {
        range = { start: pos, end, kind: "image" };
      }
    } else if (body[pos] === "[") {
      range = definitionRange(body, pos, foundDefinitionLabels);
      if (range === null && body.startsWith("[^", pos)) {
        const end = footnoteEnd(body, pos);
        if (end !== null) {
          range = { start: pos, end, kind: "footnote" };
        }
      } else if (range === null) {
        const end = linkEnd(body, pos, false, definitionLabels);
        if (end !== null) {
          range = { start: pos, end, kind: "link" };
        }
      }
    } else if (body[pos] === "<") {
      HTML_TAG_PATTERN.lastIndex = pos;
      const match = HTML_TAG_PATTERN.exec(body);
      if (match !== null && match.index === pos) {
        range = { start: pos, end: pos + match[0].length, kind: "html" };
      }
    } else if (body.startsWith("http://", pos) || body.startsWith("https://", pos)) {
      BARE_URL_PATTERN.lastIndex = pos;
      const match = BARE_URL_PATTERN.exec(body);
      if (match !== null && match.index === pos) {
        range = { start: pos, end: pos + match[0].length, kind: "url" };
      }
    } else if (body[pos] === "#") {
      const end = tagEnd(body, pos);
      if (end !== null) {
        range = { start: pos, end, kind: "tag" };
      }
    }

    if (range !== null) {
      ranges.push(range);
      pos = range.end;
    } else {
      pos += advance;
    }
  }

  return ranges;
}

function collectProtectedRanges(body: string): ProtectedRange[] {
  // Definitions can follow their uses, so collect their labels in a first
  // pass (shortcut references stay plain text there) and protect them in the second.
  const definitionLabels = new Set<string>();
  scanProtectedRanges(body, new Set(), definitionLabels);
  return scanProtectedRanges(body, definitionLabels, null);
}

function previousCharacter(body: string, end: number): { character: string; start: number } | null {
  if (end <= 0) {
    return null;
  }
  let start = end - 1;
  const unit = body.charCodeAt(start);
  if (unit >= 0xdc00 && unit <= 0xdfff && start > 0) {
    const high = body.charCodeAt(start - 1);
    if (high >= 0xd800 && high <= 0xdbff) {
      start -= 1;
    }
  }
  return { character: body.slice(start, end), start };
}

export function formatCjkSpacing(body: string): { text: string; edits: TextEdit[] } {
  const protectedRanges = collectProtectedRanges(body);
  const edits: TextEdit[] = [];

  const pushSpaceEdit = (from: number, to: number) => {
    if (to - from !== 1) {
      edits.push({ from, to, insert: " " });
    }
  };

  // Boundaries between the nearest non-space characters: any characters in
  // between are U+0020 spaces by construction, so a newline or tab breaks the pair.
  const units: Array<{ character: string; start: number; end: number }> = [];
  for (let i = 0; i < body.length;) {
    const character = charAt(body, i);
    units.push({ character, start: i, end: i + character.length });
    i += character.length;
  }

  let left: { character: string; start: number; end: number } | null = null;
  for (const unit of units) {
    if (unit.character === " ") {
      continue;
    }
    if (left !== null) {
      const followingWordOrSymbol = isAsciiWord(unit.character) || AFTER_CJK.has(unit.character);
      const precedingWordOrSymbol = isAsciiWord(left.character) || BEFORE_CJK.has(left.character);
      const isBoundary =
        (isCjk(left.character) && followingWordOrSymbol) ||
        (isCjk(unit.character) && precedingWordOrSymbol);

      if (isBoundary && !overlapsProtected(protectedRanges, left.start, unit.end)) {
        pushSpaceEdit(left.end, unit.start);
      }
    }
    left = unit;
  }

  for (const range of protectedRanges) {
    if (!EXCEPTION_KINDS.has(range.kind)) {
      continue;
    }

    let gapStart = range.start;
    while (gapStart > 0 && body[gapStart - 1] === " ") {
      gapStart -= 1;
    }
    const before = previousCharacter(body, gapStart);
    if (
      before !== null &&
      isCjk(before.character) &&
      !overlapsProtected(protectedRanges, before.start, range.start)
    ) {
      pushSpaceEdit(gapStart, range.start);
    }

    let gapEnd = range.end;
    while (gapEnd < body.length && body[gapEnd] === " ") {
      gapEnd += 1;
    }
    const afterCharacter = charAt(body, gapEnd);
    if (
      afterCharacter !== "" &&
      isCjk(afterCharacter) &&
      !overlapsProtected(protectedRanges, range.end, gapEnd + afterCharacter.length)
    ) {
      pushSpaceEdit(range.end, gapEnd);
    }
  }

  edits.sort((a, b) => a.from - b.from || a.to - b.to);
  const uniqueEdits: TextEdit[] = [];
  for (const edit of edits) {
    const previous = uniqueEdits.at(-1);
    if (previous !== undefined && edit.from < previous.to) {
      continue;
    }
    if (previous !== undefined && edit.from === previous.from && edit.to === previous.to) {
      continue;
    }
    uniqueEdits.push(edit);
  }

  let text = "";
  let cursor = 0;
  for (const edit of uniqueEdits) {
    text += body.slice(cursor, edit.from);
    text += edit.insert;
    cursor = edit.to;
  }
  text += body.slice(cursor);

  return { text, edits: uniqueEdits };
}
