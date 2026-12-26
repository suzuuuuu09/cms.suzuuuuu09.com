import { describe, expect, it } from "vite-plus/test";
import { findReferencedPaths, publicPathOf } from "../src/article-references";

describe("findReferencedPaths", () => {
  it("finds the forms existing articles use to point at each other", () => {
    const body = [
      "https://suzuuuuu09.com/blog/exhibit-tgs-2025",
      "[ARM STRIKE - suzuuuuu09.com](https://suzuuuuu09.com/product/arm-strike)",
      "https://suzuuuuu09.com/product/shadow-blocker/",
      "去年の [`TGS2025の出展`](/blog/exhibit-tgs-2026) に続いて",
      "[[/product/yomi|Yomi]]",
      "[自己紹介](/about)",
    ].join("\n");

    expect([...findReferencedPaths(body)].sort()).toEqual([
      "/about",
      "/blog/exhibit-tgs-2025",
      "/blog/exhibit-tgs-2026",
      "/product/arm-strike",
      "/product/shadow-blocker",
      "/product/yomi",
    ]);
  });

  it("ignores other sites, inline code and deeper paths", () => {
    const body = [
      "[記事](https://jahir.dev/blog/astro-reading-time)",
      "- `/blog/example` → 通常の HTML として表示",
      "https://suzuuuuu09.com/blog/category/tech",
      "https://suzuuuuu09.com/aboutme",
      "設定例：`https://suzuuuuu09.com/blog/inline-example`",
      "```md",
      "https://suzuuuuu09.com/blog/fenced-example",
      "```",
    ].join("\n");

    expect(findReferencedPaths(body)).toEqual(new Set());
  });

  it("ignores a wiki-style article link quoted inside a closed fence", () => {
    const body = [
      "```md",
      "[[/blog/fenced-wiki]]",
      "![[a.png]]",
      "https://suzuuuuu09.com/blog/fenced-url",
      "```",
      "https://suzuuuuu09.com/blog/after-fence",
    ].join("\n");

    expect([...findReferencedPaths(body)]).toEqual(["/blog/after-fence"]);
  });

  it("does not treat an unclosed fence as code, but still removes a later closed fence", () => {
    const body = [
      "~~~~",
      "https://suzuuuuu09.com/blog/after-unclosed-fence",
      "```md",
      "https://suzuuuuu09.com/blog/inside-later-fence",
      "```",
      "https://suzuuuuu09.com/blog/after-later-fence",
    ].join("\n");

    expect([...findReferencedPaths(body)].sort()).toEqual([
      "/blog/after-later-fence",
      "/blog/after-unclosed-fence",
    ]);
  });

  it("requires the closing fence to be at least as long as the opening fence", () => {
    const body = [
      "````md",
      "https://suzuuuuu09.com/blog/inside-long",
      "```",
      "https://suzuuuuu09.com/blog/still-inside-long",
      "``````",
      "https://suzuuuuu09.com/blog/after-long",
      "```md",
      "https://suzuuuuu09.com/blog/inside-short",
      "`````",
      "https://suzuuuuu09.com/blog/after-short",
    ].join("\n");

    expect([...findReferencedPaths(body)].sort()).toEqual([
      "/blog/after-long",
      "/blog/after-short",
    ]);
  });

  it.each([1, 2, 3])("treats a fence indented by %i space(s) as code", (spaces) => {
    const fence = " ".repeat(spaces) + "```";
    const body = [
      fence,
      "https://suzuuuuu09.com/blog/inside-indented",
      fence,
      "https://suzuuuuu09.com/blog/after-indented",
    ].join("\n");

    expect([...findReferencedPaths(body)]).toEqual(["/blog/after-indented"]);
  });

  it.each([4, 5])("does not treat a fence indented by %i spaces as code", (spaces) => {
    const fence = " ".repeat(spaces) + "```";
    const body = [fence, "https://suzuuuuu09.com/blog/between-indented", fence].join("\n");

    expect([...findReferencedPaths(body)]).toEqual(["/blog/between-indented"]);
  });

  it("closes a tilde fence only with tildes", () => {
    const body = [
      "~~~md",
      "https://suzuuuuu09.com/blog/inside-tilde",
      "```",
      "https://suzuuuuu09.com/blog/still-inside-tilde",
      "~~~",
      "https://suzuuuuu09.com/blog/after-tilde",
    ].join("\n");

    expect([...findReferencedPaths(body)]).toEqual(["/blog/after-tilde"]);
  });

  it.each(["``", "~~"])("does not treat a two-character run %s as a fence", (run) => {
    const body = [run, "https://suzuuuuu09.com/blog/between-short-runs", run].join("\n");

    expect([...findReferencedPaths(body)]).toEqual(["/blog/between-short-runs"]);
  });

  it("finds a bare path at the start of any line", () => {
    const body = ["/blog/first-line", "本文", "/blog/later-line", "~~~", "/blog/after-unclosed"];

    expect([...findReferencedPaths(body.join("\n"))]).toEqual([
      "/blog/first-line",
      "/blog/later-line",
      "/blog/after-unclosed",
    ]);
  });

  it("finds a bare path on the line after a one-character first line", () => {
    expect([...findReferencedPaths("a\n/blog/second-line")]).toEqual(["/blog/second-line"]);
  });

  it("ends a URL where inline code follows it directly", () => {
    expect([...findReferencedPaths("https://suzuuuuu09.com/blog/post`code`")]).toEqual([
      "/blog/post",
    ]);
  });

  it("finishes within five seconds on fence-heavy bodies with and without a closing fence", () => {
    const unclosed = "````\n" + "```\n".repeat(200_000);
    // Every opener here is unclosed because each later run is shorter. The
    // long final line is what made the previous expression rescan the body
    // for every capture length it backtracked through, so this case keeps
    // a quadratic implementation detectable even at a five-second budget.
    const decreasingRuns: string[] = [];
    for (let length = 2000; length >= 100; length -= 100) {
      decreasingRuns.push("`".repeat(length));
    }
    const decreasing = decreasingRuns.join("\n") + "\n" + "x".repeat(20_000_000);

    let startedAt = performance.now();
    expect(findReferencedPaths("```\n".repeat(200_000))).toEqual(new Set());
    expect(performance.now() - startedAt).toBeLessThan(5000);

    startedAt = performance.now();
    expect(findReferencedPaths(unclosed)).toEqual(new Set());
    expect(performance.now() - startedAt).toBeLessThan(5000);

    startedAt = performance.now();
    expect(findReferencedPaths(decreasing)).toEqual(new Set());
    expect(performance.now() - startedAt).toBeLessThan(5000);
  });

  it("ends a URL at the punctuation that follows it in a sentence", () => {
    const body = [
      "詳しくは https://suzuuuuu09.com/blog/exhibit-tgs-2025。",
      "（https://suzuuuuu09.com/product/yomi）",
      "See https://suzuuuuu09.com/product/arm-strike.",
    ].join("\n");

    expect([...findReferencedPaths(body)].sort()).toEqual([
      "/blog/exhibit-tgs-2025",
      "/product/arm-strike",
      "/product/yomi",
    ]);
  });

  it("treats encoded and capitalized slugs as the same article", () => {
    expect(findReferencedPaths("https://suzuuuuu09.com/blog/My%2DPost")).toEqual(
      new Set(["/blog/my-post"]),
    );
  });
});

describe("publicPathOf", () => {
  it("places collection articles under their collection by slug", () => {
    expect(publicPathOf({ id: "blog/2025年総括.md", type: "blog", slug: "2025-summary" })).toBe(
      "/blog/2025-summary",
    );
  });

  it.each([
    ["surrounding whitespace", "  my-post\n", "/blog/my-post"],
    ["repeated leading slashes", "///my-post", "/blog/my-post"],
    ["capital letters", "My-Post", "/blog/my-post"],
    ["all of them at once", "  ///My-Post  ", "/blog/my-post"],
    ["a slash inside the slug, which stays", "series/Part-1", "/blog/series/part-1"],
    ["a malformed percent escape, which stays", "/100%-Done", "/blog/100%-done"],
  ])("normalizes a slug with %s", (_case, slug, path) => {
    expect(publicPathOf({ id: "blog/post.md", type: "blog", slug })).toBe(path);
  });

  it("has no page for the profile, which the top page shows", () => {
    expect(publicPathOf({ id: "about.md", type: "page", slug: "about" })).toBe("/about");
    expect(publicPathOf({ id: "privacy-policy.md", type: "page", slug: "privacy-policy" })).toBe(
      "/privacy-policy",
    );
    expect(publicPathOf({ id: "profile.md", type: "page", slug: "profile" })).toBeNull();
  });
});
