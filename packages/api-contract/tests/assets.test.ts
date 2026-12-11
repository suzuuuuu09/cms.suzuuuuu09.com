import { describe, expect, it } from "vite-plus/test";
import { ASSET_KEY_RE, extractReferencedAssetKeys, type ReferencingArticle } from "../src/assets";

function article(frontmatterRaw: string, body = ""): ReferencingArticle {
  return { id: "product/app.md", body, frontmatterRaw };
}

describe("ASSET_KEY_RE", () => {
  it("accepts both the pre-ADR-094 key form and the suffixed form uploads now mint", () => {
    expect(ASSET_KEY_RE.test("assets/my-post-1700000000000.webp")).toBe(true);
    expect(ASSET_KEY_RE.test("assets/my-post-1700000000000.mp4")).toBe(true);
    expect(ASSET_KEY_RE.test("assets/my-post-1700000000000-0123abcd.webp")).toBe(true);
    expect(ASSET_KEY_RE.test("assets/my-post-1700000000000-deadbeef.mp4")).toBe(true);
  });

  it("still rejects malformed keys", () => {
    for (const key of [
      "assets/my-post-1700000000000-0123abc.webp",
      "assets/my-post-1700000000000-0123abcde.webp",
      "assets/my-post-1700000000000-0123abcg.webp",
      "assets/my-post-1700000000000-0123ABCD.webp",
      "assets/my-post-1700000000000-0123abcd.png",
      "assets/My-Post-1700000000000-0123abcd.webp",
      "assets/my-post.webp",
      "my-post-1700000000000-0123abcd.webp",
      "assets/my-post-1700000000000-0123abcd.webp/extra",
    ]) {
      expect(ASSET_KEY_RE.test(key), key).toBe(false);
    }
  });
});

describe("extractReferencedAssetKeys wiki embeds", () => {
  it("finds the inner embed nested inside an unclosed embed", () => {
    const references = extractReferencedAssetKeys([
      article("", "![[メモ ![[foo-1700000000000-abcdef01.webp]]"),
    ]);

    expect(references.size).toBe(1);
    expect(references.get("assets/foo-1700000000000-abcdef01.webp")).toEqual(["product/app.md"]);
  });

  it("finishes within five seconds on a body of unclosed wiki embeds", () => {
    const startedAt = performance.now();

    const references = extractReferencedAssetKeys([article("", "![[".repeat(300_000))]);

    expect(references.size).toBe(0);
    expect(performance.now() - startedAt).toBeLessThan(5000);
  });
});

describe("extractReferencedAssetKeys frontmatter media fields", () => {
  it("extracts a bare thumbnail filename", () => {
    const references = extractReferencedAssetKeys([article("thumbnail: cover-123.webp\n")]);

    expect(references.get("assets/cover-123.webp")).toEqual(["product/app.md"]);
  });

  it("extracts an assets/ thumbnail without duplicating the article id", () => {
    const references = extractReferencedAssetKeys([
      article("thumbnail: assets/cover-123.webp\n", "![[cover-123.webp]]\n"),
    ]);

    expect(references.get("assets/cover-123.webp")).toEqual(["product/app.md"]);
  });

  it("extracts nested assets/ thumbnail values verbatim, as the site resolves them", () => {
    const references = extractReferencedAssetKeys([
      article("thumbnail: assets/slug/cover-123.webp\n"),
      {
        id: "product/embed.md",
        body: "",
        frontmatterRaw: 'thumbnail: "![[assets/slug/cover-456.webp]]"\n',
      },
    ]);

    expect(references.get("assets/slug/cover-123.webp")).toEqual(["product/app.md"]);
    expect(references.get("assets/slug/cover-456.webp")).toEqual(["product/embed.md"]);
  });

  it("extracts an assets/ thumbnail whose filename contains a space", () => {
    const references = extractReferencedAssetKeys([
      article("thumbnail: assets/cover image.webp\n"),
    ]);

    expect(references.get("assets/cover image.webp")).toEqual(["product/app.md"]);
  });

  it("does not count an assets/ media value carrying a .. segment", () => {
    const references = extractReferencedAssetKeys([article("thumbnail: assets/../x.webp\n")]);

    expect(references.size).toBe(0);
  });

  it("does not count a wiki-wrapped thumbnail with an alias suffix the site does not resolve", () => {
    const references = extractReferencedAssetKeys([
      article('thumbnail: "![[cover-123.webp|300]]"\n'),
    ]);

    expect(references.has("assets/cover-123.webp")).toBe(false);
    expect(references.has("assets/cover-123.webp|300")).toBe(false);
  });

  it("does not count a plain wiki-linked thumbnail the site does not resolve", () => {
    const references = extractReferencedAssetKeys([article('thumbnail: "[[cover-123.webp]]"\n')]);

    expect(references.has("assets/cover-123.webp")).toBe(false);
  });

  it("trims a trailing dot like the body scan instead of inventing a phantom key", () => {
    const references = extractReferencedAssetKeys([article("thumbnail: cover-123.webp.\n")]);

    expect(references.get("assets/cover-123.webp")).toEqual(["product/app.md"]);
    expect(references.has("assets/cover-123.webp.")).toBe(false);
  });

  it("does not count extension-less or non-image media values the site does not place under assets/", () => {
    const references = extractReferencedAssetKeys([
      { id: "product/bare.md", body: "", frontmatterRaw: "thumbnail: cover-123\n" },
      { id: "product/text.md", body: "", frontmatterRaw: "carousel:\n  - notes-456.txt\n" },
    ]);

    expect(references.size).toBe(0);
  });

  it("extracts each carousel notation the site resolves: bare, assets/, and wiki-wrapped", () => {
    const references = extractReferencedAssetKeys([
      article(
        [
          "carousel:",
          "  - bare-111.webp",
          "  - assets/prefixed-222.webp",
          '  - "![[embedded-333.webp]]"',
          '  - "[[linked-444.webp]]"',
          '  - "![[aliased-555.webp|wide]]"',
          "",
        ].join("\n"),
      ),
    ]);

    expect(references.get("assets/bare-111.webp")).toEqual(["product/app.md"]);
    expect(references.get("assets/prefixed-222.webp")).toEqual(["product/app.md"]);
    expect(references.get("assets/embedded-333.webp")).toEqual(["product/app.md"]);
    expect(references.has("assets/linked-444.webp")).toBe(false);
    expect(references.has("assets/aliased-555.webp")).toBe(false);
  });

  it("extracts a carousel written as a single string", () => {
    const references = extractReferencedAssetKeys([article("carousel: only-555.webp\n")]);

    expect(references.get("assets/only-555.webp")).toEqual(["product/app.md"]);
  });

  it("does not extract bare or wiki-wrapped filenames from unknown fields", () => {
    const references = extractReferencedAssetKeys([
      article('cover: unknown-666.webp\ndescription: "![[described-777.webp]]"\n'),
    ]);

    expect(references.has("assets/unknown-666.webp")).toBe(false);
    expect(references.has("assets/described-777.webp")).toBe(false);
  });

  it("keeps the whole-frontmatter assets/ scan for other fields", () => {
    const references = extractReferencedAssetKeys([article("cover: assets/kept-888.webp\n")]);

    expect(references.get("assets/kept-888.webp")).toEqual(["product/app.md"]);
  });

  it("ignores non-string media values and path-carrying values", () => {
    const references = extractReferencedAssetKeys([
      { id: "product/numeric.md", body: "", frontmatterRaw: "thumbnail: 12345\ncarousel: [999]\n" },
      article("thumbnail: ../escape-999.webp\n"),
      { id: "product/nested.md", body: "", frontmatterRaw: "thumbnail: sub/dir-000.webp\n" },
    ]);

    expect(references.size).toBe(0);
  });

  it("does not throw on broken YAML, and falls back to counting wiki embeds in the raw frontmatter", () => {
    const references = extractReferencedAssetKeys([
      article('thumbnail: "![[cover-123.webp]]"\nbad: key: value\n'),
    ]);

    expect(references.get("assets/cover-123.webp")).toEqual(["product/app.md"]);
  });

  it("still finds assets/ mentions in broken YAML through the raw scan", () => {
    const references = extractReferencedAssetKeys([
      article("thumbnail: assets/cover-123.webp\nbad: key: value\n"),
    ]);

    expect(references.get("assets/cover-123.webp")).toEqual(["product/app.md"]);
  });
});
