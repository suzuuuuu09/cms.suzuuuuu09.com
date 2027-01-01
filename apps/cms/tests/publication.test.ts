import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createMockArticleHandlers } from "@/server/mock/article-store";
import {
  deployStatusFromRuns,
  mainReferenceEntries,
  type MainArticleText,
  preparePublication,
  prepareUnpublish,
} from "@/server/publication";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };
const NOW = new Date("2026-12-10T00:00:00.000Z");
const TIMESTAMP = "2026-12-10T09:00+09:00";

const DRAFT_RAW = [
  "title: Draft Post",
  "slug: draft-post",
  "category: tech",
  "tags:",
  "  - cms",
  "isPublish: false",
  "customUnknownField: keep-me",
  "",
].join("\n");

const PUBLISHED_RAW = [
  "title: Live Post",
  "slug: live-post",
  "category: tech",
  "isPublish: true",
  "publishDate: 2026-01-02",
  "publishedOnce: true",
  "",
].join("\n");

function mainArticle(
  id: string,
  frontmatterRaw: string,
  type: MainArticleText["type"] = "blog",
): MainArticleText {
  return { id, type, frontmatterRaw, body: "Body.\n" };
}

describe("publication transitions", () => {
  it("sets isPublish, publishDate and publishedOnce on a first publish and leaves other lines alone", () => {
    const preparation = preparePublication({
      id: "blog/draft-post.md",
      type: "blog",
      frontmatterRaw: DRAFT_RAW,
      body: "Body.\n",
      mainArticles: [],
      now: NOW,
    });

    expect(preparation.action).toBe("publish");
    expect(preparation.frontmatterIssues).toEqual([]);
    expect(preparation.frontmatterRaw).toContain("isPublish: true\n");
    expect(preparation.frontmatterRaw).toContain(`publishDate: ${TIMESTAMP}\n`);
    expect(preparation.frontmatterRaw).toContain("publishedOnce: true\n");
    expect(preparation.frontmatterRaw).toContain("customUnknownField: keep-me\n");
    expect(preparation.frontmatterRaw).toContain("category: tech\n");
    expect(preparation.frontmatterRaw).not.toContain("updateDate:");
  });

  it("sets only updateDate when updating an already published article", () => {
    const preparation = preparePublication({
      id: "blog/live-post.md",
      type: "blog",
      frontmatterRaw: PUBLISHED_RAW,
      body: "Body.\n",
      mainFrontmatterRaw: PUBLISHED_RAW,
      mainArticles: [mainArticle("blog/live-post.md", PUBLISHED_RAW)],
      now: NOW,
    });

    expect(preparation.action).toBe("update");
    expect(preparation.frontmatterIssues).toEqual([]);
    expect(preparation.frontmatterRaw).toContain(`updateDate: ${TIMESTAMP}\n`);
    expect(preparation.frontmatterRaw).toContain("publishDate: 2026-01-02\n");
    const before = PUBLISHED_RAW.trimEnd().split("\n");
    const after = preparation.frontmatterRaw.trimEnd().split("\n");
    expect(after.filter((line) => !before.includes(line))).toEqual([`updateDate: ${TIMESTAMP}`]);
    expect(after).toHaveLength(before.length + 1);
  });

  it("updates a published article whose draft still says isPublish: false", () => {
    const preparation = preparePublication({
      id: "blog/live-post.md",
      type: "blog",
      frontmatterRaw: PUBLISHED_RAW.replace("isPublish: true", "isPublish: false"),
      body: "Body.\n",
      mainFrontmatterRaw: PUBLISHED_RAW,
      mainArticles: [mainArticle("blog/live-post.md", PUBLISHED_RAW)],
      now: NOW,
    });

    expect(preparation.action).toBe("update");
    expect(preparation.frontmatterRaw).toBe(`${PUBLISHED_RAW}updateDate: ${TIMESTAMP}\n`);
  });

  it("keeps the first publishDate when an unpublished article is published again", () => {
    const mainRaw = PUBLISHED_RAW.replace("isPublish: true", "isPublish: false");
    const preparation = preparePublication({
      id: "blog/live-post.md",
      type: "blog",
      frontmatterRaw: mainRaw,
      body: "Body.\n",
      mainFrontmatterRaw: mainRaw,
      mainArticles: [mainArticle("blog/live-post.md", mainRaw)],
      now: NOW,
    });

    expect(preparation.action).toBe("publish");
    expect(preparation.frontmatterRaw).toContain("isPublish: true\n");
    expect(preparation.frontmatterRaw).toContain("publishDate: 2026-01-02\n");
    expect(preparation.frontmatterRaw).not.toContain("updateDate:");
  });

  it("dates a republished article to this publish only when asked, even over an unreadable date", () => {
    for (const publishDate of ["2026-01-02", "2026年1月2日"]) {
      const mainRaw = PUBLISHED_RAW.replace("isPublish: true", "isPublish: false").replace(
        "2026-01-02",
        publishDate,
      );
      const prepare = (resetPublishDate?: boolean) =>
        preparePublication({
          id: "blog/live-post.md",
          type: "blog",
          frontmatterRaw: mainRaw,
          body: "Body.\n",
          mainFrontmatterRaw: mainRaw,
          mainArticles: [mainArticle("blog/live-post.md", mainRaw)],
          now: NOW,
          resetPublishDate,
        });

      expect(prepare().keptPublishDate).toBe(publishDate);
      const reset = prepare(true);
      expect(reset.frontmatterIssues).toEqual([]);
      expect(reset.keptPublishDate).toBeUndefined();
      expect(reset.frontmatterRaw).toBe(
        mainRaw.replace("isPublish: false", "isPublish: true").replace(publishDate, TIMESTAMP),
      );
    }
  });

  it("drops the old updateDate with the old publishDate, so it cannot precede the new one", () => {
    const mainRaw = `${PUBLISHED_RAW.replace("isPublish: true", "isPublish: false")}updateDate: 2026-01-03\n`;
    const { frontmatterRaw, frontmatterIssues } = preparePublication({
      id: "blog/live-post.md",
      type: "blog",
      frontmatterRaw: mainRaw,
      body: "Body.\n",
      mainFrontmatterRaw: mainRaw,
      mainArticles: [mainArticle("blog/live-post.md", mainRaw)],
      now: NOW,
      resetPublishDate: true,
    });

    expect(frontmatterIssues).toEqual([]);
    expect(frontmatterRaw).toContain(`publishDate: ${TIMESTAMP}\n`);
    expect(frontmatterRaw).toMatch(/^updateDate:$/m);
  });

  it("never moves the publishDate of an article that is live", () => {
    const preparation = preparePublication({
      id: "blog/live-post.md",
      type: "blog",
      frontmatterRaw: PUBLISHED_RAW,
      body: "Body.\n",
      mainFrontmatterRaw: PUBLISHED_RAW,
      mainArticles: [mainArticle("blog/live-post.md", PUBLISHED_RAW)],
      now: NOW,
      resetPublishDate: true,
    });

    expect(preparation.frontmatterRaw).toContain("publishDate: 2026-01-02\n");
    expect(preparation.keptPublishDate).toBeUndefined();
  });

  it("offers no date to keep on a first publish", () => {
    const preparation = preparePublication({
      id: "blog/draft-post.md",
      type: "blog",
      frontmatterRaw: `${DRAFT_RAW}publishDate:\n`,
      body: "Body.\n",
      mainArticles: [],
      now: NOW,
    });

    expect(preparation.keptPublishDate).toBeUndefined();
  });

  it("keeps the publication dates when unpublishing", () => {
    const raw = prepareUnpublish(PUBLISHED_RAW, NOW);

    expect(raw).toContain("isPublish: false\n");
    expect(raw).toContain("publishDate: 2026-01-02\n");
    expect(raw).toContain("publishedOnce: true\n");
    expect(raw).not.toContain("updateDate:");
  });

  it("publishes a fixed page without any transition", () => {
    const preparation = preparePublication({
      id: "about.md",
      type: "page",
      frontmatterRaw: "title: About\n",
      body: "About.\n",
      mainFrontmatterRaw: "title: About\n",
      mainArticles: [mainArticle("about.md", "title: About\n", "page")],
      now: NOW,
    });

    expect(preparation.action).toBe("page");
    expect(preparation.frontmatterRaw).toBe("title: About\n");
    expect(preparation.frontmatterIssues).toEqual([]);
  });

  it("reports a career pair with only one half as a frontmatter issue", () => {
    const preparation = preparePublication({
      id: "blog/draft-post.md",
      type: "blog",
      frontmatterRaw: `${DRAFT_RAW}careerDate: 2026-01-01\n`,
      body: "Body.\n",
      mainArticles: [],
      now: NOW,
    });

    expect(preparation.frontmatterIssues).toContainEqual(
      expect.objectContaining({ field: "careerDate" }),
    );
  });

  it("reports a slug already used by another article on main", () => {
    const preparation = preparePublication({
      id: "blog/draft-post.md",
      type: "blog",
      frontmatterRaw: DRAFT_RAW,
      body: "Body.\n",
      mainArticles: [
        mainArticle("blog/other.md", "title: Other\nslug: draft-post\nisPublish: true\n"),
      ],
      now: NOW,
    });

    expect(preparation.frontmatterIssues).toContainEqual(
      expect.objectContaining({ field: "slug" }),
    );
  });

  describe("names the field to fix", () => {
    const PRODUCT_RAW = "title: Product\nslug: product\nthumbnail: a.webp\n";
    const cases: Array<
      [field: string, type: MainArticleText["type"], id: string, frontmatterRaw: string]
    > = [
      ["title", "blog", "blog/a.md", DRAFT_RAW.replace("title: Draft Post", 'title: ""')],
      ["slug", "blog", "blog/a.md", DRAFT_RAW.replace("slug: draft-post", 'slug: ""')],
      ["tags", "blog", "blog/a.md", DRAFT_RAW.replace("tags:\n  - cms", "tags: cms")],
      ["description", "blog", "blog/a.md", `${DRAFT_RAW}description: 1\n`],
      ["category", "blog", "blog/a.md", DRAFT_RAW.replace("category: tech", "category: other")],
      ["emoji", "blog", "blog/a.md", `${DRAFT_RAW}emoji: 1\n`],
      ["careerDate", "blog", "blog/a.md", `${DRAFT_RAW}careerDate: 2026-01-01\n`],
      ["publishDate", "blog", "blog/a.md", `${DRAFT_RAW}publishDate: someday\n`],
      ["updateDate", "blog", "blog/a.md", `${DRAFT_RAW}updateDate: someday\n`],
      ["thumbnail", "product", "product/a.md", "title: Product\nslug: product\n"],
      ["publishDate", "product", "product/a.md", `${PRODUCT_RAW}publishDate: someday\n`],
      ["updateDate", "product", "product/a.md", `${PRODUCT_RAW}updateDate: someday\n`],
      ["title", "page", "about.md", "title: 1\n"],
    ];

    for (const [field, type, id, frontmatterRaw] of cases) {
      it(`${field} of a ${type}`, () => {
        const { frontmatterIssues } = preparePublication({
          id,
          type,
          frontmatterRaw,
          body: "Body.\n",
          mainArticles: [],
          now: NOW,
        });

        expect(new Set(frontmatterIssues.map((issue) => issue.field))).toEqual(new Set([field]));
        const messages = frontmatterIssues.map((issue) => issue.message);
        expect(messages).toEqual([...new Set(messages)]);
      });
    }
  });

  it("shows how to write a date that cannot be read", () => {
    for (const field of ["publishDate", "updateDate", "careerDate"]) {
      const { frontmatterIssues } = preparePublication({
        id: "blog/a.md",
        type: "blog",
        frontmatterRaw: `${DRAFT_RAW}careerTitle: Career\n${field === "careerDate" ? "" : "careerDate: 2026-01-01\n"}${field}: 2026-01-01T9:00+09:00\n`,
        body: "Body.\n",
        mainArticles: [],
        now: NOW,
      });

      expect(frontmatterIssues).toContainEqual({
        field,
        message: expect.stringContaining("2027-01-01T09:00+09:00"),
      });
    }
  });

  it("points at the carousel and the item in it to fix", () => {
    const { frontmatterIssues } = preparePublication({
      id: "product/a.md",
      type: "product",
      frontmatterRaw: "title: Product\nslug: product\ncarousel: [a.webp, 1]\n",
      body: "Body.\n",
      mainArticles: [],
      now: NOW,
    });

    expect(frontmatterIssues.map((issue) => issue.field)).toEqual(
      expect.arrayContaining(["carousel", "carousel.1"]),
    );
  });

  it("locks the slug once the article is live, even if main lacks publishedOnce", () => {
    const issueFields = (mainFrontmatterRaw: string) =>
      preparePublication({
        id: "blog/draft-post.md",
        type: "blog",
        frontmatterRaw: DRAFT_RAW.replace("slug: draft-post", "slug: renamed"),
        body: "Body.\n",
        mainFrontmatterRaw,
        mainArticles: [],
        now: NOW,
      }).frontmatterIssues.map((issue) => issue.field);

    const live = DRAFT_RAW.replace("isPublish: false", "isPublish: true");
    expect(issueFields(live)).toContain("slug");
    expect(issueFields(DRAFT_RAW)).not.toContain("slug");
  });

  it("accepts a product with a thumbnail", () => {
    const preparation = preparePublication({
      id: "product/a.md",
      type: "product",
      frontmatterRaw: "title: Product\nslug: product\nthumbnail: a.webp\n",
      body: "Body.\n",
      mainArticles: [],
      now: NOW,
    });

    expect(preparation.frontmatterIssues).toEqual([]);
  });

  it("keeps reference problems out of the frontmatter issues", () => {
    const preparation = preparePublication({
      id: "blog/draft-post.md",
      type: "blog",
      frontmatterRaw: DRAFT_RAW,
      body: "See [[missing]] and [[other-draft]].\n",
      mainArticles: [
        mainArticle(
          "blog/other-draft.md",
          "title: Other Draft\nslug: other-draft\nisPublish: false\n",
        ),
      ],
      now: NOW,
    });

    expect(preparation.frontmatterIssues).toEqual([]);
    expect(preparation.referenceIssues.map(({ code, target }) => ({ code, target }))).toEqual([
      { code: "reference.unresolved", target: "missing" },
      { code: "reference.draft", target: "other-draft" },
    ]);
  });
});

describe("articles on main as reference targets", () => {
  it("falls back to the file name for a missing slug, and treats fixed pages as published", () => {
    const entries = mainReferenceEntries([
      mainArticle("blog/live-post.md", PUBLISHED_RAW),
      mainArticle("blog/notes.mdx-tips.md", "isPublish: false\n"),
      mainArticle("about.md", "title: About\n", "page"),
    ]);

    expect(entries).toEqual([
      {
        collection: "blog",
        filePath: "blog/live-post.md",
        basename: "live-post.md",
        slug: "live-post",
        title: "Live Post",
        isPublish: true,
      },
      {
        collection: "blog",
        filePath: "blog/notes.mdx-tips.md",
        basename: "notes.mdx-tips.md",
        slug: "notes.mdx-tips",
        title: "",
        isPublish: false,
      },
      {
        collection: "page",
        filePath: "about.md",
        basename: "about.md",
        slug: "about",
        title: "About",
        isPublish: true,
      },
    ]);
  });
});

describe("deploy status of a published commit (ADR-083)", () => {
  const run = (status: string, conclusion: string | null, htmlUrl = "https://example.com/run") => ({
    status,
    conclusion,
    htmlUrl,
  });

  it("is unknown when the runs cannot be read", () => {
    expect(deployStatusFromRuns(null)).toEqual({ status: "unknown", runUrl: null });
  });

  it("is pending until every run has completed", () => {
    const pending = { status: "pending", runUrl: null };

    expect(deployStatusFromRuns([])).toEqual(pending);
    expect(deployStatusFromRuns([run("completed", "failure"), run("in_progress", null)])).toEqual(
      pending,
    );
  });

  it("is success when every run succeeded or was not needed", () => {
    const runs = ["success", "skipped", "neutral"].map((conclusion) =>
      run("completed", conclusion),
    );

    expect(deployStatusFromRuns(runs)).toEqual({ status: "success", runUrl: null });
  });

  it("is failure with the link to the first run that failed", () => {
    const runs = [
      run("completed", "success", "https://example.com/1"),
      run("completed", "cancelled", "https://example.com/2"),
      run("completed", "failure", "https://example.com/3"),
    ];

    expect(deployStatusFromRuns(runs)).toEqual({
      status: "failure",
      runUrl: "https://example.com/2",
    });
    expect(deployStatusFromRuns([run("completed", null, "")])).toEqual({
      status: "failure",
      runUrl: null,
    });
  });
});

describe("publication on the mock store", () => {
  async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
    return (await promise.then(
      () => expect.unreachable("expected a rejection"),
      (error: unknown) => error,
    )) as CmsApiHttpError;
  }

  it("publishes with the shared transition and refuses an invalid article with 422", async () => {
    const handlers = createMockArticleHandlers();
    const created = await handlers.createArticle(web, {
      type: "blog",
      slug: "valid-post",
      title: "Valid Post",
      category: "tech",
    });

    const result = await handlers.publishArticle(web, {
      id: created.id,
      revision: created.revision,
    });

    expect(result.status).toBe("published");
    const main = await handlers.getArticle(web, { id: created.id, ref: "main" });
    expect(main.frontmatterRaw).toContain("isPublish: true\n");
    expect(main.frontmatterRaw).toContain("publishedOnce: true\n");
    expect(main).toMatchObject({ status: "published", hasDraft: false, onMain: true });

    const invalid = await handlers.createArticle(web, {
      type: "blog",
      slug: "career-post",
      title: "Career Post",
      category: "tech",
    });
    const edited = await handlers.updateArticle(web, {
      id: invalid.id,
      revision: invalid.revision,
      frontmatterRaw: `${invalid.frontmatterRaw}careerDate: 2026-01-01\n`,
    });

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: invalid.id, revision: edited.revision }),
    );
    expect(error.status).toBe(422);
    expect(error.code).toBe("INVALID_FRONTMATTER");
    expect(error.details?.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "careerDate" })]),
    );
    expect(await handlers.getArticle(web, { id: invalid.id, ref: "draft" })).toMatchObject({
      hasDraft: true,
      onMain: false,
      revision: edited.revision,
    });
  });

  it("republishes with a new date through the store when asked", async () => {
    const handlers = createMockArticleHandlers();
    const created = await handlers.createArticle(web, {
      type: "blog",
      slug: "redated",
      title: "Redated",
      category: "tech",
    });
    await handlers.publishArticle(web, { id: created.id, revision: created.revision });
    const live = await handlers.getArticle(web, { id: created.id, ref: "draft" });
    await handlers.unpublishArticle(web, { id: created.id, revision: live.revision });
    const unpublished = await handlers.getArticle(web, { id: created.id, ref: "draft" });
    const dated = await handlers.updateArticle(web, {
      id: created.id,
      revision: unpublished.revision,
      frontmatterRaw: unpublished.frontmatterRaw.replace(
        /^publishDate: .*$/m,
        "publishDate: 2020-01-02",
      ),
    });
    expect(await handlers.getPublicationCheck(web, { id: created.id })).toMatchObject({
      keptPublishDate: "2020-01-02",
    });

    await handlers.publishArticle(web, {
      id: created.id,
      revision: dated.revision,
      resetPublishDate: true,
    });

    const main = await handlers.getArticle(web, { id: created.id, ref: "main" });
    expect(main.frontmatterRaw).toMatch(/^publishDate: 20\d\d-/m);
    expect(main.frontmatterRaw).not.toContain("2020-01-02");
  });

  it("unpublishes main only and keeps an editing draft", async () => {
    const handlers = createMockArticleHandlers();
    const created = await handlers.createArticle(web, {
      type: "blog",
      slug: "round-trip",
      title: "Round Trip",
      category: "tech",
      body: "First.\n",
    });
    await handlers.publishArticle(web, { id: created.id, revision: created.revision });
    const published = await handlers.getArticle(web, { id: created.id, ref: "draft" });
    const draft = await handlers.updateArticle(web, {
      id: created.id,
      revision: published.revision,
      body: "Edited.\n",
    });

    const result = await handlers.unpublishArticle(web, {
      id: created.id,
      revision: draft.revision,
    });

    expect(result.status).toBe("unpublished");
    const main = await handlers.getArticle(web, { id: created.id, ref: "main" });
    expect(main.frontmatterRaw).toContain("isPublish: false\n");
    expect(main.frontmatterRaw).toContain("publishedOnce: true\n");
    expect(main.status).toBe("unpublished");
    const current = await handlers.getArticle(web, { id: created.id, ref: "draft" });
    expect(current).toMatchObject({ body: "Edited.\n", hasDraft: true, onMain: true });
  });

  it("answers NOT_PUBLISHED for an article that is not published on main", async () => {
    const handlers = createMockArticleHandlers();
    const draft = await handlers.getArticle(web, {
      id: "blog/phase0-hello-world.md",
      ref: "draft",
    });

    const error = await rejectionOf(
      handlers.unpublishArticle(web, { id: draft.id, revision: draft.revision }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("NOT_PUBLISHED");
  });

  it("deletes a main article into the removed list and restores it from history", async () => {
    const handlers = createMockArticleHandlers();
    const id = "product/sample-project.md";
    const main = await handlers.getArticle(web, { id, ref: "draft" });

    const result = await handlers.deleteArticle(web, { id, revision: main.revision });

    expect(result.id).toBe(id);
    expect((await rejectionOf(handlers.getArticle(web, { id, ref: "draft" }))).status).toBe(404);
    const removed = await handlers.listArticles(web, { removed: true, limit: 20 });
    expect(removed.items.map((item) => item.id)).toEqual([id, "blog/discarded-idea.md"]);
    expect(removed.items.map((item) => item.onMain)).toEqual([false, false]);

    const [lifecycle] = await handlers.listHistory(web, { id });
    const [version] = await handlers.listVersions(web, {
      id,
      lifecycle: lifecycle?.lifecycleId ?? undefined,
    });
    const restored = await handlers.restoreVersion(web, {
      id,
      revision: null,
      commit: version?.commit ?? "",
    });
    expect(restored).toMatchObject({
      id,
      status: "draft",
      hasDraft: true,
      onMain: false,
      slug: "sample-project",
    });
    expect(restored.body).toContain("Sample Portfolio Product");
    expect(restored.frontmatterRaw).toContain("isPublish: false\n");
    expect(restored.frontmatterRaw).toContain("publishDate:\n");
    expect(restored.frontmatterRaw).toContain("updateDate:\n");
    expect(restored.frontmatterRaw).not.toContain("publishedOnce");
    const saved = await handlers.getArticle(web, { id, ref: "draft" });
    expect(saved.frontmatterRaw).toContain("isPublish: false\n");
    expect(saved.frontmatterRaw).not.toContain("publishedOnce");
  });

  it("answers NOT_ON_MAIN for a draft-only article", async () => {
    const handlers = createMockArticleHandlers();
    const draft = await handlers.getArticle(web, {
      id: "blog/phase0-hello-world.md",
      ref: "draft",
    });

    const error = await rejectionOf(
      handlers.deleteArticle(web, { id: draft.id, revision: draft.revision }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("NOT_ON_MAIN");
  });
});

describe("career of profile.md", () => {
  const issuesOf = (frontmatterRaw: string) =>
    preparePublication({
      id: "profile.md",
      type: "page",
      frontmatterRaw,
      body: "Body.\n",
      mainArticles: [],
      now: NOW,
    }).frontmatterIssues;

  it("accepts an empty list and items with blank optional fields", () => {
    expect(issuesOf("career: []\n")).toEqual([]);
    expect(
      issuesOf("career:\n  - start: 2026-03-16\n    end:\n    title: 入会\n    description:\n"),
    ).toEqual([]);
  });

  it.each([
    ["a page without a career, which the site cannot build", "title: Profile\n"],
    [
      "an end that is an empty string",
      "career:\n  - start: 2026-03-16\n    end: ''\n    title: 入会\n",
    ],
    ["a two-digit year", "career:\n  - start: 0026-03-16\n    title: 入会\n"],
    [
      "a title the site would read as a date",
      "career:\n  - start: 2026-03-16\n    title: 2026-04-01\n",
    ],
    [
      "a note the site would read as a time",
      "career:\n  - start: 2026-03-16\n    title: 入会\n    description: 2026-04-01T09:00:00+09:00\n",
    ],
    ["a blank list", "career:\n"],
    ["a blank title", "career:\n  - start: 2026-03-16\n    title:\n"],
    ["a blank start", "career:\n  - start:\n    title: 入会\n"],
    ["a date that does not exist", "career:\n  - start: 2026-02-30\n    title: 入会\n"],
    [
      "an end before the start",
      "career:\n  - start: 2026-03-16\n    end: 2025-01-01\n    title: 入会\n",
    ],
  ])("stops publishing %s", (_, frontmatterRaw) => {
    expect(issuesOf(frontmatterRaw)).toEqual([expect.objectContaining({ field: "career" })]);
  });
});
