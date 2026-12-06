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

  it("has no page for the profile, which the top page shows", () => {
    expect(publicPathOf({ id: "about.md", type: "page", slug: "about" })).toBe("/about");
    expect(publicPathOf({ id: "privacy-policy.md", type: "page", slug: "privacy-policy" })).toBe(
      "/privacy-policy",
    );
    expect(publicPathOf({ id: "profile.md", type: "page", slug: "profile" })).toBeNull();
  });
});
