import { describe, expect, it } from "vite-plus/test";
import { mergeArticle, resolveRegions } from "@/lib/article-merge";

const base = {
  body: "# 見出し\n\n一段落目\n\n二段落目\n\n三段落目\n",
  frontmatterRaw: "title: 見出し\ncategory: tech\ndescription: 説明\n",
};

describe("mergeArticle", () => {
  it("merges edits to different paragraphs and different frontmatter fields", () => {
    const local = {
      body: "# 見出し\n\n一段落目（端末で加筆）\n\n二段落目\n\n三段落目\n",
      frontmatterRaw: "title: 新しい見出し\ncategory: tech\ndescription: 説明\n",
    };
    const remote = {
      body: "# 見出し\n\n一段落目\n\n二段落目\n\n三段落目（別端末で加筆）\n",
      frontmatterRaw: "title: 見出し\ncategory: tech\ndescription: 別端末の説明\n",
    };

    expect(mergeArticle({ articleType: "blog", base, local, remote })).toEqual({
      kind: "merged",
      content: {
        body: "# 見出し\n\n一段落目（端末で加筆）\n\n二段落目\n\n三段落目（別端末で加筆）\n",
        frontmatterRaw: "title: 新しい見出し\ncategory: tech\ndescription: 別端末の説明\n",
      },
    });
  });
});

describe("mergeArticle conflicts", () => {
  it("reports both sides of a paragraph edited on both devices as a conflict hunk", () => {
    const local = { ...base, body: "# 見出し\n\n一段落目（端末）\n\n二段落目\n\n三段落目\n" };
    const remote = { ...base, body: "# 見出し\n\n一段落目（別端末）\n\n二段落目\n\n三段落目\n" };

    expect(mergeArticle({ articleType: "blog", base, local, remote })).toEqual({
      kind: "conflict",
      reason: "hunks",
      body: [
        { kind: "ok", text: "# 見出し\n\n" },
        {
          kind: "conflict",
          local: "一段落目（端末）\n",
          base: "一段落目\n",
          remote: "一段落目（別端末）\n",
        },
        { kind: "ok", text: "\n二段落目\n\n三段落目\n" },
      ],
      frontmatter: [{ kind: "ok", text: base.frontmatterRaw }],
    });
  });

  it("hands a cleanly merged but invalid frontmatter to manual resolution", () => {
    const productBase = { body: "本文\n", frontmatterRaw: "title: 作品\ndescription: 説明\n" };
    const local = {
      ...productBase,
      frontmatterRaw: `thumbnail: a.png\n${productBase.frontmatterRaw}`,
    };
    const remote = {
      ...productBase,
      frontmatterRaw: `${productBase.frontmatterRaw}carousel: [b.png]\n`,
    };

    expect(
      mergeArticle({ articleType: "product", base: productBase, local, remote }),
    ).toMatchObject({
      kind: "conflict",
      reason: "invalid-frontmatter",
      body: [{ kind: "ok", text: "本文\n" }],
      frontmatter: [
        {
          kind: "conflict",
          local: local.frontmatterRaw,
          base: productBase.frontmatterRaw,
          remote: remote.frontmatterRaw,
        },
      ],
    });
  });

  it("hands a changed slug of a published article to manual resolution", () => {
    const publishedBase = { body: "", frontmatterRaw: "title: 題\nauthor: suzu\nslug: live\n" };
    const local = { body: "", frontmatterRaw: "title: 題\nauthor: suzu\nslug: moved\n" };
    const remote = { body: "", frontmatterRaw: "title: 新しい題\nauthor: suzu\nslug: live\n" };
    const input = { articleType: "blog", base: publishedBase, local, remote } as const;

    expect(mergeArticle(input).kind).toBe("merged");
    expect(mergeArticle({ ...input, isPublishedOnMain: true })).toMatchObject({
      kind: "conflict",
      reason: "invalid-frontmatter",
    });
  });

  it("offers the frontmatter for resolution when it merges invalid next to body hunks", () => {
    const productBase = { body: "本文\n", frontmatterRaw: "title: 作品\ndescription: 説明\n" };
    const local = {
      body: "端末の本文\n",
      frontmatterRaw: `thumbnail: a.png\n${productBase.frontmatterRaw}`,
    };
    const remote = {
      body: "別端末の本文\n",
      frontmatterRaw: `${productBase.frontmatterRaw}carousel: [b.png]\n`,
    };

    expect(
      mergeArticle({ articleType: "product", base: productBase, local, remote }),
    ).toMatchObject({
      kind: "conflict",
      frontmatter: [
        { kind: "conflict", local: local.frontmatterRaw, remote: remote.frontmatterRaw },
      ],
    });
  });

  it("treats identical sides as merged even without a stored base", () => {
    const same = { body: "同じ本文\n", frontmatterRaw: base.frontmatterRaw };

    expect(
      mergeArticle({ articleType: "blog", base: undefined, local: same, remote: same }),
    ).toEqual({ kind: "merged", content: same });
  });

  it("asks for manual resolution when the base text was never stored", () => {
    const local = { ...base, body: "端末の本文\n" };
    const remote = { ...base, body: "別端末の本文\n" };

    expect(mergeArticle({ articleType: "blog", base: undefined, local, remote })).toEqual({
      kind: "conflict",
      reason: "missing-base",
      body: [{ kind: "conflict", local: "端末の本文\n", base: "", remote: "別端末の本文\n" }],
      frontmatter: [{ kind: "ok", text: base.frontmatterRaw }],
    });
  });
});

describe("resolveRegions", () => {
  const regions = [
    { kind: "ok" as const, text: "前\n" },
    { kind: "conflict" as const, local: "端末\n", base: "元\n", remote: "別端末\n" },
    { kind: "ok" as const, text: "後\n" },
  ];

  it("builds the text from the side chosen for each conflict hunk", () => {
    expect(resolveRegions(regions, ["local"])).toBe("前\n端末\n後\n");
    expect(resolveRegions(regions, ["remote"])).toBe("前\n別端末\n後\n");
    expect(resolveRegions(regions, ["both"])).toBe("前\n端末\n別端末\n後\n");
    expect(resolveRegions(regions, [{ manual: "手で直した\n" }])).toBe("前\n手で直した\n後\n");
  });

  it("keeps both sides on separate lines when the local side lacks a final newline", () => {
    const tail = [{ kind: "conflict" as const, local: "端末", base: "元", remote: "別端末" }];
    expect(resolveRegions(tail, ["both"])).toBe("端末\n別端末");
  });

  it("treats a hunk without a choice as unresolved", () => {
    expect(resolveRegions(regions, [])).toBeNull();
  });
});
