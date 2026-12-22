import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  checkDraftFrontmatter,
  duplicateFrontmatter,
  editFrontmatterField,
  frontmatterForPublishedArticle,
  InvalidFrontmatterError,
  readFrontmatter,
} from "../src/frontmatter";

const blogRaw = `# 手で書いたコメント
title: 旧タイトル
slug: old-slug
emoji: 🗒️
category: tech
tags:
  - cms
customUnknownField: keep me
isPublish: false
publishDate:
`;

describe("duplicateFrontmatter", () => {
  const published = `# 手で書いたコメント
title: "旧: タイトル"
slug: old-slug
tags:
  - cms
customUnknownField: keep me # メモ
careerDate: 2025-04
isPublish: true
publishDate: "2026-01-02T00:00:00+09:00"
updateDate: 2026-02-03
publishedOnce: true
modifiedDate: 2026-02-04
`;

  it("returns to an unpublished state and keeps every other line as written", () => {
    expect(duplicateFrontmatter(published, { slug: "new-slug" })).toBe(`# 手で書いたコメント
title: "旧: タイトル"
slug: new-slug
tags:
  - cms
customUnknownField: keep me # メモ
careerDate: 2025-04
isPublish: false
publishDate:
updateDate:
`);
  });

  it("takes a new title, or leaves it blank when emptied", () => {
    const renamed = duplicateFrontmatter(published, { slug: "new-slug", title: " 続編 " });
    const emptied = duplicateFrontmatter(published, { slug: "new-slug", title: "" });

    expect(readFrontmatter(renamed)).toMatchObject({ fields: { title: "続編" } });
    expect(emptied).toContain("\ntitle:\n");
  });

  it("refuses broken YAML instead of rewriting only the part that parsed", () => {
    expect(() =>
      duplicateFrontmatter("title: a\nbad: key: value\nslug: s\n", { slug: "copy" }),
    ).toThrow(InvalidFrontmatterError);
  });
});

describe("frontmatterForPublishedArticle (ADR-114)", () => {
  const early = `# 手で書いたコメント
title: "旧: 題名"
slug: early-slug
customUnknownField: keep me # メモ
isPublish: false
publishDate:
updateDate:
modifiedDate: 2025-01-01
`;
  const current = `title: 新しい題名
slug: public-slug
isPublish: true
publishDate: "2026-01-02T00:00:00+09:00"
updateDate:
publishedOnce: true
`;

  it("keeps the current publication fields as written and restores every other line", () => {
    expect(frontmatterForPublishedArticle("blog", early, current)).toBe(`# 手で書いたコメント
title: "旧: 題名"
slug: public-slug
customUnknownField: keep me # メモ
isPublish: true
publishDate: "2026-01-02T00:00:00+09:00"
updateDate:
publishedOnce: true
`);
  });

  it("fills in the publication fields of a version without any frontmatter", () => {
    expect(readFrontmatter(frontmatterForPublishedArticle("blog", "", current))).toEqual({
      ok: true,
      fields: {
        slug: "public-slug",
        isPublish: true,
        publishDate: "2026-01-02T00:00:00+09:00",
        updateDate: null,
        publishedOnce: true,
      },
    });
  });

  it("leaves a version from after the first publication and a fixed page unchanged", () => {
    const later = `${early}publishedOnce: true\n`;

    expect(frontmatterForPublishedArticle("blog", later, current)).toBe(later);
    expect(frontmatterForPublishedArticle("page", early, current)).toBe(early);
  });

  it("leaves YAML it cannot read unchanged, for the save check to refuse", () => {
    const broken = "title: a\nbad: key: value\n";

    expect(frontmatterForPublishedArticle("blog", broken, current)).toBe(broken);
    expect(frontmatterForPublishedArticle("blog", early, broken)).toBe(early);
  });
});

describe("editFrontmatterField", () => {
  it("changes only the edited line, keeping comments, blanks and unknown fields", () => {
    const edited = editFrontmatterField(blogRaw, "title", "新タイトル");

    expect(edited).toBe(blogRaw.replace("title: 旧タイトル", "title: 新タイトル"));
  });

  it("writes a cleared field as a blank key like the templates do", () => {
    const edited = editFrontmatterField(blogRaw, "category", null);

    expect(edited).toContain("\ncategory:\n");
  });

  it("appends a field the article did not have yet", () => {
    const edited = editFrontmatterField("title: a\n", "careerTitle", "賞");

    expect(edited).toBe("title: a\ncareerTitle: 賞\n");
  });

  it("starts a field in empty frontmatter", () => {
    expect(editFrontmatterField("", "title", "題名")).toBe("title: 題名\n");
  });

  it("refuses broken YAML instead of rewriting only the part that parsed", () => {
    const broken = "title: a\nbad: key: value\nslug: s\ncustomUnknownField: keep me\n";

    let caught: unknown;
    try {
      editFrontmatterField(broken, "title", "新タイトル");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(InvalidFrontmatterError);
    expect(caught).toMatchObject({ line: 2 });
  });

  it("refuses frontmatter that is not a key-value mapping", () => {
    expect(() => editFrontmatterField("- a\n- b\n", "title", "題名")).toThrow(
      InvalidFrontmatterError,
    );
    expect(() => editFrontmatterField("- a\n- b\n", "title", "題名")).toThrow(
      "Frontmatter must be key: value pairs.",
    );
  });
});

describe("readFrontmatter", () => {
  it("returns the fields of valid YAML", () => {
    expect(readFrontmatter(blogRaw)).toMatchObject({
      ok: true,
      fields: { title: "旧タイトル", tags: ["cms"], publishDate: null },
    });
  });

  it("reports the line of a syntax error", () => {
    const result = readFrontmatter("title: a\nbad: key: value\nslug: s\n");

    expect(result).toMatchObject({ ok: false, line: 2 });
  });

  it("treats empty frontmatter as no fields", () => {
    expect(readFrontmatter("")).toEqual({ ok: true, fields: {} });
  });
});

describe("checkDraftFrontmatter", () => {
  it("accepts an unfinished draft made from the template", () => {
    const raw = "title:\nslug: new\ncategory:\ntags:\nisPublish: false\n";

    expect(checkDraftFrontmatter("blog", raw)).toEqual([]);
  });

  it("rejects a blog category outside the site's list", () => {
    const issues = checkDraftFrontmatter("blog", "category: diary\n");

    expect(issues).toEqual([expect.objectContaining({ field: "category" })]);
  });

  it("rejects a product that sets both a thumbnail and a carousel", () => {
    const raw = "thumbnail: assets/a.webp\ncarousel:\n  - assets/b.webp\n";

    expect(checkDraftFrontmatter("product", raw)).toEqual([
      expect.objectContaining({ field: "thumbnail" }),
    ]);
  });

  it("leaves a half-filled career pair to the publish check", () => {
    expect(checkDraftFrontmatter("blog", "careerDate: 2026-01-01\n")).toEqual([]);
  });

  it("rejects a changed slug that breaks the slug rule", () => {
    const issues = checkDraftFrontmatter("blog", "slug: Bad Slug\n", "slug: old\n");

    expect(issues).toEqual([expect.objectContaining({ field: "slug" })]);
  });

  it("does not re-judge an existing slug that predates the slug rule", () => {
    expect(checkDraftFrontmatter("blog", "slug: Old_Slug\n", "slug: Old_Slug\n")).toEqual([]);
  });

  it("rejects changing the slug of an article that has been published", () => {
    const previous = "slug: live\npublishedOnce: true\n";

    const issues = checkDraftFrontmatter("blog", "slug: moved\npublishedOnce: true\n", previous);

    expect(issues).toEqual([expect.objectContaining({ field: "slug" })]);
  });

  it("refuses to drop publishedOnce, which would unlock the slug on the next save", () => {
    const previous = "slug: live\npublishedOnce: true\n";

    expect(checkDraftFrontmatter("blog", "slug: live\n", previous)).toEqual([
      expect.objectContaining({ field: "publishedOnce" }),
    ]);
    expect(checkDraftFrontmatter("blog", "slug: live\npublishedOnce: false\n", previous)).toEqual([
      expect.objectContaining({ field: "publishedOnce" }),
    ]);
  });

  it("reports a syntax error without a field", () => {
    expect(checkDraftFrontmatter("blog", "tags: [\n")).toEqual([
      expect.objectContaining({ field: null }),
    ]);
  });

  it("rejects frontmatter that is not a key-value mapping", () => {
    expect(checkDraftFrontmatter("blog", "- a\n- b\n")).toEqual([
      expect.objectContaining({ field: null }),
    ]);
  });
});

// Real articles may be private drafts and this repository is public, so they are
// only read from a local checkout and never copied into fixtures.
const realContentDir = process.env.CMS_EDITOR_POC_CONTENT_DIR;

function listRealArticles(contentDir: string): string[] {
  return [
    ...["blog", "product"].flatMap((dir) =>
      readdirSync(join(contentDir, dir))
        .filter((name) => name.endsWith(".md"))
        .map((name) => join(dir, name)),
    ),
    "templates/blog.md",
    "templates/product.md",
  ];
}

describe.skipIf(!realContentDir)("frontmatter of the real articles", () => {
  // The describe body runs even when skipped, so nothing is read without the directory.
  const files = realContentDir ? listRealArticles(realContentDir) : [];

  it.each(files)("%s changes by exactly one line when one field is edited", (file) => {
    const text = readFileSync(join(realContentDir ?? "", file), "utf8");
    const raw = /^---\n([\s\S]*?\n)---/.exec(text)?.[1] ?? "";

    const before = raw.split("\n");
    const after = editFrontmatterField(raw, "title", "編集後").split("\n");

    expect(after.length).toBe(before.length);
    expect(after.filter((line, i) => line !== before[i])).toHaveLength(1);
  });
});
