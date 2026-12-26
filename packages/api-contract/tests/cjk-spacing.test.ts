import { describe, expect, it } from "vite-plus/test";
import { formatBody, formatCjkSpacing, type TextEdit } from "../src/formatting";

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

type Case = [input: string, expected: string];

const cases: Case[] = [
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
  ["日本`x`日本abc", "日本 `x` 日本 abc"],
  ["𠮷`code`𠮷", "𠮷 `code` 𠮷"],
  ["", ""],
];

const casesAtSyntaxBoundaries: Record<string, Case[]> = {
  "fenced code": [
    ["   ~~~\n日本abc\n   ~~~\n日本abc", "   ~~~\n日本abc\n   ~~~\n日本 abc"],
    ["    ~~~\n日本abc\n    ~~~", "    ~~~\n日本 abc\n    ~~~"],
    ["文~~~\n日本abc", "文~~~\n日本 abc"],
    ["~~\n日本abc\n~~", "~~\n日本 abc\n~~"],
    ["~~~ a`b\n日本abc\n~~~\n日本abc", "~~~ a`b\n日本abc\n~~~\n日本 abc"],
    ["``` a`b\n日本abc", "``` a`b\n日本 abc"],
    ["````\n```\n日本abc\n````\n日本abc", "````\n```\n日本abc\n````\n日本 abc"],
    ["~~~\n~~~ x\n日本abc\n~~~\n日本abc", "~~~\n~~~ x\n日本abc\n~~~\n日本 abc"],
    ["~~~\n    ~~~\n日本abc\n~~~\n日本abc", "~~~\n    ~~~\n日本abc\n~~~\n日本 abc"],
    ["~~~\n日本abc\n~~~ \t\n日本abc", "~~~\n日本abc\n~~~ \t\n日本 abc"],
    ["~~~\n日本abc", "~~~\n日本abc"],
  ],
  "inline code": [
    ["日本``a`日本abc``日本", "日本 ``a`日本abc`` 日本"],
    ["`日本abc", "`日本 abc"],
    ["``日本abc`", "``日本 abc`"],
  ],
  "math and currency": [
    ["$ 日本abc$", "$ 日本 abc$"],
    ["$日本abc\nx$", "$ 日本 abc\nx$"],
    ["$5日本abc $6", "$5 日本 abc $6"],
    ["$a\\$日本abc$", "$a\\$日本abc$"],
    ["$日本abc$5", "$ 日本 abc$5"],
    ["$$日本abc", "$$ 日本 abc"],
  ],
  "wiki links and footnotes": [
    ["[[日本abc\nx]]", "[[日本 abc\nx]]"],
    ["![[日本abc", "![[日本 abc"],
    ["[^日本abc]", "[^日本abc]"],
    ["[^日本abc 注]", "[^日本 abc 注]"],
  ],
  "definitions and shortcut references": [
    [
      "[日本abc  Foo]\n\n[日本ABC foo]: https://example.com",
      "[日本abc  Foo]\n\n[日本ABC foo]: https://example.com",
    ],
    [
      "   [日本abc]: https://example.com/日本abc\n日本abc",
      "   [日本abc]: https://example.com/日本abc\n日本 abc",
    ],
    ["    [日本abc]: https://example.com/a", "    [日本 abc]: https://example.com/a"],
  ],
  "link labels and destinations": [
    ["[日本abc\\]日本abc](x)", "[日本abc\\]日本abc](x)"],
    ["[a[日本abc]日本abc](x)", "[a[日本abc]日本abc](x)"],
    ["[`]`日本abc](x)", "[`]`日本abc](x)"],
    ["[a](日本abc(日本abc)日本abc)", "[a](日本abc(日本abc)日本abc)"],
    ["[a](<日本)abc>)日本abc", "[a](<日本)abc>) 日本 abc"],
    ['[a](x "日本)abc")日本abc', '[a](x "日本)abc") 日本 abc'],
    ["[a](x\\)日本abc)", "[a](x\\)日本abc)"],
    ["[a](<x)日本abc>)", "[a](<x)日本abc>)"],
    ["[a](<日本abc)日本abc", "[a](<日本abc) 日本 abc"],
    ['[a](x "y)日本abc")', '[a](x "y)日本abc")'],
    ['[a]("y)日本abc")', '[a]("y)日本abc")'],
    ['[a](x"y)日本abc")', '[a](x"y) 日本 abc")'],
    ["[a](日本abc", "[a](日本 abc"],
    ["[a][日本abc", "[a][日本 abc"],
  ],
  tags: [
    ["#日本abc 日本abc", "#日本abc 日本 abc"],
    ["文#日本abc", "文#日本 abc"],
    ["##日本abc", "##日本 abc"],
    ["#日本abc#日本abc", "#日本abc#日本 abc"],
  ],
  escapes: [
    ["\\`日本abc`", "\\`日本 abc`"],
    ["\\[日本abc](x)", "\\[日本 abc](x)"],
  ],
  "HTML and URLs": [
    ["<!-- 日本abc", "<!-- 日本abc"],
    ["<!DOCTYPE 日本abc>日本abc", "<!DOCTYPE 日本abc>日本 abc"],
    ["<?日本abc?>日本abc", "<?日本abc?>日本 abc"],
    ["<日本abc>", "<日本 abc>"],
    ["http://example.com/日本abc", "http://example.com/日本abc"],
  ],
};

describe("formatCjkSpacing", () => {
  function expectSpacing(input: string, expected: string) {
    const { text, edits } = formatCjkSpacing(input);

    expect(text).toBe(expected);
    expect(applyEdits(input, edits)).toBe(text);
    expect(formatCjkSpacing(text)).toEqual({ text, edits: [] });
  }

  it.each(cases)("%j -> %j", expectSpacing);

  describe.each(Object.entries(casesAtSyntaxBoundaries))("at the boundaries of %s", (_, group) => {
    it.each(group)("%j -> %j", expectSpacing);
  });

  it("returns sorted non-overlapping edits against the original string", () => {
    const { edits } = formatCjkSpacing("中文字符串english中文字符串。");
    expect(edits).toEqual([
      { from: 5, to: 5, insert: " " },
      { from: 12, to: 12, insert: " " },
    ]);
  });
});

const formatBodyCases: Case[] = [
  ["本文\u200bの中", "本文の中"],
  ["## 見出し\u200bテスト", "## 見出しテスト"],
  ["- 項目\u200b1\n- 項目\u200b2", "- 項目 1\n- 項目 2"],
  ["- 親\n    - 子\u200b\n    続き\u200b", "- 親\n    - 子\n    続き"],
  ["- 親\n\n    段落\u200b", "- 親\n\n    段落"],
  ["1. 親\n    子\u200b\n\n1) 親\n    子\u200b", "1. 親\n    子\n\n1) 親\n    子"],
  ["**太字\u200b**です", "**太字**です"],
  ["あ\u200b\u200b\u200bい", "あい"],
  ["日本\u200bAPI", "日本 API"],
  ["日本 \u200b API", "日本 API"],
  ["\u200b本文\u200b", "本文"],
  ["\u200b", ""],
  ["```\nコード\u200b\n```\n外\u200b", "```\nコード\u200b\n```\n外"],
  ["~~~\nコード\u200b\n~~~\n外\u200b", "~~~\nコード\u200b\n~~~\n外"],
  ["    コード\u200b\n    2行目\u200b\n\n外\u200b", "    コード\u200b\n    2 行目\u200b\n\n外"],
  ["段落\n\n\tタブ\u200b", "段落\n\n\tタブ\u200b"],
  ["- 親\n\n段落\n\n    コード\u200b", "- 親\n\n段落\n\n    コード\u200b"],
  ["- 親\n\n```\n- 偽\n```\n\n    コード\u200b", "- 親\n\n```\n- 偽\n```\n\n    コード\u200b"],
  ["`コード\u200b`と外\u200b", "`コード\u200b` と外"],
  ["https://example.com/a\u200bb 外\u200b", "https://example.com/a\u200bb 外"],
  ["[ラベル\u200b](https://example.com/a\u200bb)", "[ラベル](https://example.com/a\u200bb)"],
  ["![代替\u200b](images/a\u200b.png)", "![代替](images/a\u200b.png)"],
  [
    "[`コード\u200b`とラベル\u200b](https://example.com/a\u200bb)",
    "[`コード\u200b`とラベル](https://example.com/a\u200bb)",
  ],
  [
    "[![内側\u200b](inner\u200b.png)](https://example.com/outer\u200b)",
    "[![内側](inner\u200b.png)](https://example.com/outer\u200b)",
  ],
  ["![[画像\u200b.png]]", "![[画像\u200b.png]]"],
  ["[[記事\u200b名]]", "[[記事\u200b名]]"],
  [
    "[リンク\u200b][ref]\n\n[ref]: https://example.com/\u200ba",
    "[リンク][ref]\n\n[ref]: https://example.com/\u200ba",
  ],
  [
    "[用語\u200b名][]と[用語\u200b名]\n\n[用語\u200b名]: https://example.com",
    "[用語\u200b名][] と [用語\u200b名]\n\n[用語\u200b名]: https://example.com",
  ],
  ["本文[^1]\n\n[^1]: 脚注の\u200b本文", "本文[^1]\n\n[^1]: 脚注の本文"],
  [
    "[^1]: 脚注の\u200b[リンク\u200b](https://a\u200b.com)と`コード\u200b`",
    "[^1]: 脚注の[リンク](https://a\u200b.com)と`コード\u200b`",
  ],
  ['<img src="a\u200b.png">外\u200b', '<img src="a\u200b.png">外'],
  ["#タグ\u200b名", "#タグ名"],
  ["\u{1f468}\u200d\u{1f469}\u200d\u{1f467}", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"],
  ["\u200b`コード\u200b`\u200b", "`コード\u200b`"],
  ["日本\u200bAPI\u200b日本", "日本 API 日本"],
  ["[^注\u200b]: 本文\u200b", "[^注\u200b]: 本文"],
  ["   [^1]: 本文\u200b", "   [^1]: 本文"],
  ["#`コード\u200b`", "#`コード\u200b`"],
];

const strippedIndentedLines: Array<[reason: string, ...Case]> = [
  ["a paragraph continues into it", "段落\n    続き\u200b", "段落\n    続き"],
  ["it is only three spaces deep", "段落\n\n   三つ\u200b", "段落\n\n   三つ"],
  [
    "it follows a paragraph after earlier code",
    "    コード\u200b\n外\u200b\n    続き\u200b",
    "    コード\u200b\n外\n    続き",
  ],
  ["it belongs to a two-digit list item", "10. 親\n\n    子\u200b", "10. 親\n\n    子"],
  ["it belongs to an indented list item", " - 親\n\n    子\u200b", " - 親\n\n    子"],
  ["it belongs to an empty list item", "-\n\n    子\u200b", "-\n\n    子"],
];

const preservedIndentedCode: Array<[reason: string, body: string]> = [
  ["a blank line splits it", "    コード\u200b\n\n    続き\u200b"],
  ["it follows a line that only looks like a list item", "a. 親\n\n    コード\u200b"],
];

describe("formatBody", () => {
  function expectFormatted(input: string, expected: string) {
    const { text, edits } = formatBody(input);

    expect(text).toBe(expected);
    expect(applyEdits(input, edits)).toBe(text);
    for (let i = 1; i < edits.length; i += 1) {
      expect(edits[i]!.from).toBeGreaterThanOrEqual(edits[i - 1]!.to);
    }
    expect(formatBody(text)).toEqual({ text, edits: [] });
  }

  it.each(formatBodyCases)("%j -> %j", expectFormatted);

  it.each(strippedIndentedLines)(
    "strips U+200B from an indented line when %s",
    (_reason, input, expected) => expectFormatted(input, expected),
  );

  it.each(preservedIndentedCode)("keeps U+200B in indented code when %s", (_reason, body) =>
    expectFormatted(body, body),
  );

  it("matches formatCjkSpacing when there is no U+200B", () => {
    for (const [input] of [...cases, ...Object.values(casesAtSyntaxBoundaries).flat()]) {
      expect(formatBody(input)).toEqual(formatCjkSpacing(input));
    }
  });
});
