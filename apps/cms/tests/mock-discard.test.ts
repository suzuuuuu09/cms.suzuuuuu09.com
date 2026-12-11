import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createMockArticleHandlers } from "@/server/mock/article-store";

// The mock is the store whenever GitHub is not configured, so it answers like the GitHub store.
const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };
const PUBLISHED_ID = "product/sample-project.md";
const DRAFT_ONLY_ID = "blog/phase0-hello-world.md";

async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as CmsApiHttpError;
}

describe("discarding a draft in the mock store", () => {
  it("returns a published article to its main text", async () => {
    const handlers = createMockArticleHandlers();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const draft = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
      body: "Unwanted.",
    });

    const result = await handlers.discardDraft(web, { id: PUBLISHED_ID, revision: draft.revision });

    expect(result.article).toMatchObject({ body: main.body, hasDraft: false });
    const reopened = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    expect(reopened.body).toBe(main.body);
  });

  it("removes a draft that never reached main", async () => {
    const handlers = createMockArticleHandlers();
    const draft = await handlers.getArticle(web, { id: DRAFT_ONLY_ID, ref: "draft" });

    const result = await handlers.discardDraft(web, {
      id: DRAFT_ONLY_ID,
      revision: draft.revision,
    });

    expect(result.article).toBeNull();
    const { items } = await handlers.listArticles(web, { limit: 20 });
    expect(items.map((item) => item.id)).not.toContain(DRAFT_ONLY_ID);
  });

  it("answers NO_DRAFT for an article without a draft, whatever revision was sent", async () => {
    const handlers = createMockArticleHandlers();

    const error = await rejectionOf(
      handlers.discardDraft(web, { id: PUBLISHED_ID, revision: "stale" }),
    );

    expect(error.code).toBe("NO_DRAFT");
  });

  it("refuses a stale revision and keeps the draft", async () => {
    const handlers = createMockArticleHandlers();

    const error = await rejectionOf(
      handlers.discardDraft(web, { id: DRAFT_ONLY_ID, revision: "stale" }),
    );

    expect(error.code).toBe("REVISION_CONFLICT");
    expect((await handlers.getArticle(web, { id: DRAFT_ONLY_ID, ref: "draft" })).hasDraft).toBe(
      true,
    );
  });

  it("keeps a discarded draft readable from the removed-article list and its history", async () => {
    const handlers = createMockArticleHandlers();
    const draft = await handlers.getArticle(web, { id: DRAFT_ONLY_ID, ref: "draft" });
    const saved = await handlers.updateArticle(web, {
      id: DRAFT_ONLY_ID,
      revision: draft.revision,
      body: "Last words.",
    });

    const closed = await handlers.discardDraft(web, {
      id: DRAFT_ONLY_ID,
      revision: saved.revision,
    });

    const removed = await handlers.listArticles(web, { removed: true, limit: 20 });
    expect(removed.items.map((item) => item.id)).toContain(DRAFT_ONLY_ID);
    const [lifecycle] = await handlers.listHistory(web, { id: DRAFT_ONLY_ID });
    expect(lifecycle).toMatchObject({ lifecycleId: closed.lifecycleId, state: "discarded" });
    const versions = await handlers.listVersions(web, {
      id: DRAFT_ONLY_ID,
      lifecycle: closed.lifecycleId,
    });
    const latest = await handlers.getVersion(web, {
      id: DRAFT_ONLY_ID,
      commit: versions[0]?.commit ?? "",
    });
    expect([versions.length, latest.body]).toEqual([2, "Last words."]);
  });

  it("restores a discarded draft, but not over an article recreated under its ID", async () => {
    const handlers = createMockArticleHandlers();
    const draft = await handlers.getArticle(web, { id: DRAFT_ONLY_ID, ref: "draft" });
    const { lifecycleId } = await handlers.discardDraft(web, {
      id: DRAFT_ONLY_ID,
      revision: draft.revision,
    });
    const [version] = await handlers.listVersions(web, {
      id: DRAFT_ONLY_ID,
      lifecycle: lifecycleId,
    });
    const input = { id: DRAFT_ONLY_ID, revision: null, commit: version?.commit ?? "" };

    const restored = await handlers.restoreVersion(web, input);
    expect(restored).toMatchObject({ body: draft.body, hasDraft: true });
    const [latest] = await handlers.listVersions(web, { id: DRAFT_ONLY_ID });
    expect(latest?.restoredFrom).toBe(input.commit);

    await handlers.discardDraft(web, { id: DRAFT_ONLY_ID, revision: restored.revision });
    await handlers.createArticle(web, { type: "blog", slug: "phase0-hello-world", body: "New." });
    const refused = await rejectionOf(handlers.restoreVersion(web, input));

    expect(refused.code).toBe("REVISION_CONFLICT");
    expect((await handlers.getArticle(web, { id: DRAFT_ONLY_ID, ref: "draft" })).body).toBe("New.");
  });

  it("refuses to restore a discarded draft whose slug another article now uses", async () => {
    const handlers = createMockArticleHandlers();
    const draft = await handlers.getArticle(web, { id: DRAFT_ONLY_ID, ref: "draft" });
    const { lifecycleId } = await handlers.discardDraft(web, {
      id: DRAFT_ONLY_ID,
      revision: draft.revision,
    });
    const [version] = await handlers.listVersions(web, {
      id: DRAFT_ONLY_ID,
      lifecycle: lifecycleId,
    });
    const other = await handlers.createArticle(web, {
      type: "blog",
      slug: "other",
      body: "Other.",
    });
    await handlers.updateArticle(web, {
      id: other.id,
      revision: other.revision,
      slug: "phase0-hello-world",
    });

    const refused = await rejectionOf(
      handlers.restoreVersion(web, {
        id: DRAFT_ONLY_ID,
        revision: null,
        commit: version?.commit ?? "",
      }),
    );

    expect(refused).toMatchObject({ status: 409, code: "SLUG_ALREADY_USED" });
    const gone = await rejectionOf(handlers.getArticle(web, { id: DRAFT_ONLY_ID, ref: "draft" }));
    expect(gone.code).toBe("NOT_FOUND");
  });

  it("restores a deleted published article as an unpublished draft", async () => {
    const handlers = createMockArticleHandlers();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    await handlers.deleteArticle(web, { id: PUBLISHED_ID, revision: main.revision });
    const [lifecycle] = await handlers.listHistory(web, { id: PUBLISHED_ID });
    const [version] = await handlers.listVersions(web, {
      id: PUBLISHED_ID,
      lifecycle: lifecycle?.lifecycleId ?? undefined,
    });

    const restored = await handlers.restoreVersion(web, {
      id: PUBLISHED_ID,
      revision: null,
      commit: version?.commit ?? "",
    });

    expect(restored).toMatchObject({
      status: "draft",
      hasDraft: true,
      onMain: false,
      slug: "sample-project",
    });
    expect(restored.frontmatterRaw).toContain("isPublish: false\n");
    expect(restored.frontmatterRaw).toContain("publishDate:\n");
    expect(restored.frontmatterRaw).toContain("updateDate:\n");
    expect(restored.frontmatterRaw).not.toContain("publishedOnce");
    const saved = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    expect(saved.frontmatterRaw).toContain("isPublish: false\n");
    expect(saved.frontmatterRaw).not.toContain("publishedOnce");
  });

  it("restores a version without publishedOnce onto a draft-only article that carries it", async () => {
    const handlers = createMockArticleHandlers();
    const created = await handlers.createArticle(web, {
      type: "blog",
      slug: "other",
      body: "Other.",
    });
    const [version] = await handlers.listVersions(web, { id: created.id });
    const marked = await handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      frontmatterRaw: `${created.frontmatterRaw}publishedOnce: true\n`,
    });

    const restored = await handlers.restoreVersion(web, {
      id: created.id,
      revision: marked.revision,
      commit: version?.commit ?? "",
    });

    expect(restored).toMatchObject({ status: "draft", hasDraft: true, onMain: false });
    expect(restored.frontmatterRaw).not.toContain("publishedOnce");
  });

  it("restores a deleted fixed page without adding publication fields", async () => {
    const handlers = createMockArticleHandlers();
    const main = await handlers.getArticle(web, { id: "about.md", ref: "draft" });
    await handlers.deleteArticle(web, { id: "about.md", revision: main.revision });
    const [lifecycle] = await handlers.listHistory(web, { id: "about.md" });
    const [version] = await handlers.listVersions(web, {
      id: "about.md",
      lifecycle: lifecycle?.lifecycleId ?? undefined,
    });

    const restored = await handlers.restoreVersion(web, {
      id: "about.md",
      revision: null,
      commit: version?.commit ?? "",
    });

    expect(restored.frontmatterRaw).toBe(main.frontmatterRaw);
    expect(restored).toMatchObject({
      status: "draft",
      hasDraft: true,
      onMain: false,
      slug: "about",
    });
  });

  it("starts an edited published article's history from its published text", async () => {
    const handlers = createMockArticleHandlers();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    await handlers.updateArticle(web, { id: PUBLISHED_ID, revision: main.revision, body: "Edit." });

    const [lifecycle] = await handlers.listHistory(web, { id: PUBLISHED_ID });
    const versions = await handlers.listVersions(web, { id: PUBLISHED_ID });
    const oldest = await handlers.getVersion(web, {
      id: PUBLISHED_ID,
      commit: versions.at(-1)?.commit ?? "",
    });

    expect(lifecycle?.state).toBe("editing");
    expect(oldest.body).toBe(main.body);
  });
});
