import { describe, expect, it } from "vite-plus/test";
import { formatCjkSpacing, type TextEdit } from "../src/formatting";

function applyEdits(body: string, edits: TextEdit[]): string {
  let result = "";
  let cursor = 0;
  for (const edit of edits) {
    result += body.slice(cursor, edit.from);
    result += edit.insert;
    cursor = edit.to;
  }
  result += body.slice(cursor);
  return result;
}

const cases: Array<[input: string, expected: string]> = [
  ["日本語englishひらがな", "日本語 english ひらがな"],
  ["カタカナenglishカタカナ", "カタカナ english カタカナ"],
  ["한글english한글", "한글 english 한글"],
  ["ﾊﾝｶｸｶﾀｶﾅenglish１２３全角数字", "ﾊﾝｶｸｶﾀｶﾅ english１２３全角数字"],
  [
    "中文字符串[english](http://example.com)中文字符串。",
    "中文字符串 [english](http://example.com) 中文字符串。",
  ],
  ["中文字符串`code`中文字符串。", "中文字符串 `code` 中文字符串。"],
  ["#标签A #标签2标签", "#标签A #标签2标签"],
  ["[[这是一个数学公式english]]", "[[这是一个数学公式english]]"],
  ["![[这是一个数学公式english.jpg]]", "![[这是一个数学公式english.jpg]]"],
  ["[这是english](这是english.md)", "[这是english](这是english.md)"],
  ["![这是english](这是english.jpg)", "![这是english](这是english.jpg)"],
  ["日本語  API", "日本語 API"],
  ["日本語 API", "日本語 API"],
  ["```\n日本abc\n```\n日本abc", "```\n日本abc\n```\n日本 abc"],
  ["~~~\n日本abc\n~~~\n日本abc", "~~~\n日本abc\n~~~\n日本 abc"],
  ["$x+y日本$", "$x+y日本$"],
  ["$$\n日本abc\n$$", "$$\n日本abc\n$$"],
  ["<span>日本abc</span>", "<span>日本 abc</span>"],
  ["<!-- 日本abc -->日本abc", "<!-- 日本abc -->日本 abc"],
  ["値は$x$です", "値は $x$ です"],
  ["[[記事]]を見る", "[[記事]] を見る"],
  ["日本[[記事]]", "日本 [[記事]]"],
  ["https://example.com/日本abc", "https://example.com/日本abc"],
  ["日本https://example.com", "日本https://example.com"],
  ["脚注[^1]日本", "脚注[^1]日本"],
  ["日本語_強調_", "日本語_強調_"],
  ["**太字**english", "**太字**english"],
  ["*これは英語englishです*", "*これは英語 english です*"],
  ["(注)日本", "(注) 日本"],
  ["日本(注)", "日本 (注)"],
  ["😀日本abc", "😀日本 abc"],
  ["日本¥100円", "日本 ¥100 円"],
  ["# 日本語abc", "# 日本語 abc"],
  ["日本  `code`  日本", "日本 `code` 日本"],
  ["![alt](image.jpg)日本", "![alt](image.jpg)日本"],
  ["![[image.jpg]]日本", "![[image.jpg]]日本"],
  ["日本$$x$$日本", "日本$$x$$日本"],
  [
    "[日本語english][ref]\n\n[ref]: https://example.com",
    "[日本語english][ref]\n\n[ref]: https://example.com",
  ],
  [
    "![日本語english][ref]\n\n[ref]: https://example.com/a.png",
    "![日本語english][ref]\n\n[ref]: https://example.com/a.png",
  ],
  [
    "[日本語english][]\n\n[日本語english]: https://example.com",
    "[日本語english][]\n\n[日本語english]: https://example.com",
  ],
  [
    "[日本語english]\n\n[日本語english]: https://example.com",
    "[日本語english]\n\n[日本語english]: https://example.com",
  ],
  ["[日本語english]", "[日本語 english]"],
  ["- [ ] 日本語API", "- [ ] 日本語 API"],
  [
    "日本[記事][ref]を見る\n\n[ref]: https://example.com",
    "日本 [記事][ref] を見る\n\n[ref]: https://example.com",
  ],
  ["", ""],
];

describe("formatCjkSpacing", () => {
  it.each(cases)("%j -> %j", (input, expected) => {
    const { text, edits } = formatCjkSpacing(input);

    expect(text).toBe(expected);
    expect(applyEdits(input, edits)).toBe(text);
    expect(formatCjkSpacing(text)).toEqual({ text, edits: [] });
  });

  it("emits no edit for an already single space", () => {
    expect(formatCjkSpacing("日本語 API").edits).toEqual([]);
  });

  it("returns sorted non-overlapping edits against the original string", () => {
    const { edits } = formatCjkSpacing("中文字符串english中文字符串。");
    expect(edits).toEqual([
      { from: 5, to: 5, insert: " " },
      { from: 12, to: 12, insert: " " },
    ]);
  });
});
