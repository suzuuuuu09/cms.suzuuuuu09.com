import { describe, expect, it } from "vite-plus/test";
import {
  articleIdSchema,
  getArticleTypeFromId,
  MANAGED_FIXED_PAGES,
  slugSchema,
  validateArticleId,
} from "../src/article-id";

describe("validateArticleId", () => {
  it("accepts valid blog, product, and fixed page IDs", () => {
    expect(validateArticleId("blog/hello-world.md")).toEqual({
      ok: true,
      id: "blog/hello-world.md",
      type: "blog",
    });
    expect(validateArticleId("product/my-app.md")).toEqual({
      ok: true,
      id: "product/my-app.md",
      type: "product",
    });
    for (const pageId of MANAGED_FIXED_PAGES) {
      expect(validateArticleId(pageId)).toEqual({
        ok: true,
        id: pageId,
        type: "page",
      });
    }
  });

  it("preserves legacy non-ASCII and spaced filenames in managed collections", () => {
    expect(validateArticleId("blog/日本語 テスト記事.md")).toEqual({
      ok: true,
      id: "blog/日本語 テスト記事.md",
      type: "blog",
    });
    expect(getArticleTypeFromId("product/My App v2.md")).toBe("product");
  });

  it("rejects traversal, absolute paths, nested paths, backslashes, and unmanaged files", () => {
    const invalidIds = [
      "",
      "   ",
      " blog/a.md",
      "blog/a.md ",
      "../secret.md",
      "blog/../secret.md",
      "/blog/a.md",
      "blog/sub/a.md",
      "blog\\a.md",
      "other/a.md",
      "blog/.md",
      "blog/a..md",
      "blog/a.txt",
      "blog/a\u0000.md",
      "blog/%2e%2e.md",
      "blog/a%2fb.md",
      "blog/a%5cb.md",
      "unknown-root.md",
    ];

    for (const id of invalidIds) {
      const result = validateArticleId(id);
      expect(result.ok, `expected ${JSON.stringify(id)} to be rejected`).toBe(false);
      expect(articleIdSchema.safeParse(id).success).toBe(false);
    }
  });

  // Each ID is valid except for the one thing named, so no other check can reject it.
  it.each([
    ["a backslash", "blog/a\\b.md"],
    ["the last C0 control character", "blog/a\u001fb.md"],
    ["DEL", "blog/a\u007fb.md"],
    ["an upper-case encoded dot", "blog/a%2Eb.md"],
    ["a space before the filename", "blog/ a.md"],
  ])("rejects an ID whose only fault is %s", (_fault, id) => {
    expect(validateArticleId(id).ok).toBe(false);
  });
});

describe("slugSchema", () => {
  it("accepts valid URL-safe slugs and rejects unsafe values", () => {
    expect(slugSchema.safeParse("phase0-hello-world").success).toBe(true);
    expect(slugSchema.safeParse("v2").success).toBe(true);
    expect(slugSchema.safeParse("Hello").success).toBe(false);
    expect(slugSchema.safeParse("a--b").success).toBe(false);
    expect(slugSchema.safeParse("-abc").success).toBe(false);
    expect(slugSchema.safeParse("a/b").success).toBe(false);
    expect(slugSchema.safeParse("a".repeat(120)).success).toBe(true);
    expect(slugSchema.safeParse("a".repeat(121)).success).toBe(false);
  });
});
