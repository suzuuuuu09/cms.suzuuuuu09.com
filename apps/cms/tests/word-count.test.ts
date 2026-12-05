import { describe, expect, it } from "vite-plus/test";
import { countText } from "@/lib/word-count";

// Expected values were produced by Better Word Count 0.10.1 with comments excluded
// (docs/research/templates-and-word-count.md).
describe("countText", () => {
  it.each([
    ["日本語の文章です。", 8, 9],
    ["CMS を Cloudflare Workers で動かす", 8, 29],
    ["1,000.5 と 2026 年", 4, 16],
    ["ＡＢＣ　１２３", 1, 7],
    ["🗒️絵文字", 3, 6],
    ["[リンク](https://example.com/a-b)", 7, 30],
    ["本文%%コメント%%<!-- html -->", 2, 2],
    ["前\n\n---\n\n後", 3, 9],
  ])("counts %j as %i words and %i characters", (text, words, characters) => {
    expect(countText(text)).toEqual({ words, characters });
  });

  it("counts an empty body as zero", () => {
    expect(countText("")).toEqual({ words: 0, characters: 0 });
  });
});
