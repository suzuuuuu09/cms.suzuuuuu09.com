// Reproduces the rules of Better Word Count 0.10.1 as configured in portfolio-content
// (comments excluded), so the numbers match what the author saw in Obsidian (ADR-052).
// Written from the rules rather than copied: the plugin's license is unconfirmed.

const OBSIDIAN_COMMENT = /%%[\s\S]+?%%/g;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;

// Hiragana, katakana and the CJK unified ideographs count one word per character.
const CJK_CHAR = "[\\u3041-\\u3096\\u309D-\\u309F\\u30A1-\\u30FA\\u30FC-\\u30FF\\u4E00-\\u9FD5]";

// Any other letter (Latin, full-width Latin, Hangul, ...) joins a run with digit groups
// like `1,000.5`, apostrophes and hyphens; a hyphen-only run such as `---` is one word.
const WORD = new RegExp(
  `(?:[0-9]+(?:[,.][0-9]+)*|(?!${CJK_CHAR})[\\p{L}'’\\-])+|${CJK_CHAR}`,
  "gu",
);

export interface TextCount {
  words: number;
  /** UTF-16 code units, matching Obsidian's `text.length`. */
  characters: number;
}

export function countText(text: string): TextCount {
  const counted = text.replace(OBSIDIAN_COMMENT, "").replace(HTML_COMMENT, "");
  return {
    words: counted.match(WORD)?.length ?? 0,
    characters: counted.length,
  };
}
