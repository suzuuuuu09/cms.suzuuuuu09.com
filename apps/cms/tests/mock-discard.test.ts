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
});
