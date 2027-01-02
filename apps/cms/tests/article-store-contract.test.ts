import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiHandlers, CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createD1DraftStore } from "@/server/d1/draft-store";
import { createArticleHandlers, createGitHubArticleHandlers } from "@/server/github/article-store";
import { useTestD1 } from "./d1-database";
import { FakeGitHub } from "./fake-github";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };
const cli: CmsApiPrincipal = { actor: "cli", email: "owner@example.com", aud: "cli-aud" };

const PUBLISHED_ID = "blog/hello.md";
const PUBLISHED_FILE = [
  "---",
  "title: Hello",
  "slug: hello",
  "tags:",
  "  - intro",
  "isPublish: true",
  "publishDate: 2026-01-02",
  "publishedOnce: true",
  "---",
  "Hello body.",
  "",
].join("\n");

const d1 = useTestD1();

function createHandlers(
  kind: "github" | "d1",
  files: Record<string, string> = { [PUBLISHED_ID]: PUBLISHED_FILE, "README.md": "not an article" },
  options: { now?: () => Date; sleep?: (ms: number) => Promise<void> } = {},
) {
  const github = new FakeGitHub(files);
  const handlers: CmsApiHandlers =
    kind === "github"
      ? createGitHubArticleHandlers(github, options)
      : createArticleHandlers(github, createD1DraftStore(github, d1.db, options), options);
  return { github, handlers };
}

async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as CmsApiHttpError;
}

describe.each(["github", "d1"] as const)("article store contract (%s)", (kind) => {
  function setup() {
    return createHandlers(kind);
  }

  function setupWithClock() {
    let minutes = 0;
    return createHandlers(
      kind,
      { [PUBLISHED_ID]: PUBLISHED_FILE },
      { now: () => new Date(Date.UTC(2026, 11, 7, 9, minutes++)) },
    );
  }

  async function editPublished(handlers: CmsApiHandlers, body: string) {
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    return handlers.updateArticle(web, { id: PUBLISHED_ID, revision: main.revision, body });
  }

  async function saveBodies(handlers: CmsApiHandlers, id: string, bodies: string[]) {
    let current = await handlers.getArticle(web, { id, ref: "draft" });
    for (const body of bodies) {
      current = await handlers.updateArticle(web, { id, revision: current.revision, body });
    }
    return current;
  }

  async function discardedFresh(handlers: CmsApiHandlers) {
    const created = await handlers.createArticle(web, {
      type: "blog",
      slug: "fresh",
      body: "Old.",
    });
    const { lifecycleId } = await handlers.discardDraft(web, {
      id: "blog/fresh.md",
      revision: created.revision,
    });
    const [version] = await handlers.listVersions(web, {
      id: "blog/fresh.md",
      lifecycle: lifecycleId,
    });
    return version?.commit ?? "";
  }

  it("searches bodies, and returns them only when asked", async () => {
    const { handlers } = setup();
    const current = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: current.revision,
      body: "Draft-only wording.",
    });

    const found = await handlers.listArticles(cli, { query: "draft-only", limit: 20 });
    const replaced = await handlers.listArticles(cli, { query: "hello body", limit: 20 });
    const withBody = await handlers.listArticles(web, { includeBody: true, limit: 20 });

    expect(found.items.map((item) => item.id)).toEqual([PUBLISHED_ID]);
    expect(found.items[0]).not.toHaveProperty("body");
    expect(replaced.items).toEqual([]);
    expect(withBody.items[0]?.body).toBe("Draft-only wording.");
  });

  it("lists main articles with their publication state and leaves other files out", async () => {
    const { handlers } = setup();

    const { items } = await handlers.listArticles(web, { limit: 20 });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: PUBLISHED_ID,
      title: "Hello",
      tags: ["intro"],
      status: "published",
      hasDraft: false,
      onMain: true,
    });
    expect(items[0]?.revision).toMatch(/^v1:m:/);
  });

  it("keeps the slug of an article published without publishedOnce, whatever its draft says", async () => {
    const file = PUBLISHED_FILE.replace("publishedOnce: true\n", "");
    const { handlers } = createHandlers(kind, { [PUBLISHED_ID]: file });
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const draft = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: original.revision,
      frontmatterRaw: original.frontmatterRaw.replace("isPublish: true", "isPublish: false"),
    });
    const moving = handlers.updateArticle(cli, {
      id: PUBLISHED_ID,
      revision: draft.revision,
      slug: "moved",
    });

    expect(await rejectionOf(moving)).toMatchObject({
      code: "INVALID_FRONTMATTER",
      details: { issues: [expect.objectContaining({ field: "slug" })] },
    });
  });

  it("refuses a save based on a revision another device has moved past", async () => {
    const { handlers } = setup();
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    await handlers.updateArticle(cli, {
      id: PUBLISHED_ID,
      revision: original.revision,
      body: "CLI.\n",
    });

    const error = await rejectionOf(
      handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: original.revision,
        body: "Web.\n",
      }),
    );

    expect(error.code).toBe("REVISION_CONFLICT");
  });

  it("answers a field edit on frontmatter that is not key: value pairs with 422", async () => {
    const { handlers } = createHandlers(kind, {
      "blog/odd.md": "---\njust a string\n---\nBody\n",
    });
    const odd = await handlers.getArticle(web, { id: "blog/odd.md", ref: "draft" });

    const error = await rejectionOf(
      handlers.updateArticle(web, { id: "blog/odd.md", revision: odd.revision, title: "New" }),
    );

    expect(error.status).toBe(422);
    expect(error.code).toBe("INVALID_FRONTMATTER");
  });

  it("refuses to publish from a stale revision", async () => {
    const { handlers } = setup();

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: PUBLISHED_ID, revision: "v1:m:x" }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("REVISION_CONFLICT");
  });

  it("reports UPSTREAM_MISCONFIGURED from getSyncState when main branch is missing", async () => {
    const { github, handlers } = setup();
    github.refs.delete("refs/heads/main");

    const error = await rejectionOf(handlers.getSyncState(web));

    expect(error.status).toBe(500);
    expect(error.code).toBe("UPSTREAM_MISCONFIGURED");
  });

  it("removes a draft that never reached main from the list", async () => {
    const { handlers } = setup();
    const created = await handlers.createArticle(web, { type: "blog", slug: "fresh" });

    const result = await handlers.discardDraft(web, { id: created.id, revision: created.revision });

    expect(result.article).toBeNull();
    const { items } = await handlers.listArticles(web, { limit: 20 });
    expect(items.map((item) => item.id)).toEqual([PUBLISHED_ID]);
    const error = await rejectionOf(handlers.getArticle(web, { id: created.id, ref: "draft" }));
    expect(error.status).toBe(404);
  });

  it("answers NO_DRAFT rather than a conflict when a main-only article is sent a stale revision", async () => {
    const { handlers } = setup();

    const error = await rejectionOf(
      handlers.discardDraft(web, { id: PUBLISHED_ID, revision: "v1:d:stale" }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("NO_DRAFT");
  });

  it("lists the editing lifecycle first, then discarded ones newest first", async () => {
    const { handlers } = setupWithClock();
    const first = await saveBodies(handlers, PUBLISHED_ID, ["One."]);
    const firstClosed = await handlers.discardDraft(web, {
      id: PUBLISHED_ID,
      revision: first.revision,
    });
    const second = await saveBodies(handlers, PUBLISHED_ID, ["Two."]);
    const secondClosed = await handlers.discardDraft(web, {
      id: PUBLISHED_ID,
      revision: second.revision,
    });
    await saveBodies(handlers, PUBLISHED_ID, ["Three."]);

    const lifecycles = await handlers.listHistory(web, { id: PUBLISHED_ID });

    expect(lifecycles.map(({ state, lifecycleId }) => [state, lifecycleId])).toEqual([
      ["editing", expect.any(String)],
      ["discarded", secondClosed.lifecycleId],
      ["discarded", firstClosed.lifecycleId],
    ]);
    expect(lifecycles[2]?.startedAt).toBe("2026-12-07T09:00:00.000Z");
  });

  it("leaves out the empty start of a new article and keeps a discarded lifecycle readable", async () => {
    const { handlers } = setupWithClock();
    const created = await handlers.createArticle(web, { type: "blog", slug: "fresh" });
    const saved = await saveBodies(handlers, created.id, ["Draft text."]);
    const closed = await handlers.discardDraft(web, { id: created.id, revision: saved.revision });

    const versions = await handlers.listVersions(web, {
      id: created.id,
      lifecycle: closed.lifecycleId,
    });

    expect(versions).toHaveLength(2);
    const latest = await handlers.getVersion(web, {
      id: created.id,
      commit: versions[0]?.commit ?? "",
    });
    expect(latest).toMatchObject({ body: "Draft text.", frontmatterRaw: created.frontmatterRaw });
  });

  it("answers NOT_FOUND for a lifecycle or a version that does not exist", async () => {
    const { github, handlers } = setupWithClock();
    const mainOid = github.refs.get("refs/heads/main") ?? "";

    const lifecycle = await rejectionOf(
      handlers.listVersions(web, { id: PUBLISHED_ID, lifecycle: "20261207T000000Z-nopeee" }),
    );
    const noDraft = await rejectionOf(handlers.listVersions(web, { id: PUBLISHED_ID }));
    const absentFile = await rejectionOf(
      handlers.getVersion(web, { id: "blog/absent.md", commit: mainOid }),
    );

    expect([lifecycle.code, noDraft.code, absentFile.code]).toEqual([
      "NOT_FOUND",
      "NOT_FOUND",
      "NOT_FOUND",
    ]);
    expect(await handlers.listHistory(web, { id: PUBLISHED_ID })).toEqual([]);
  });

  it("lists removed articles by their latest title, filtered by keyword and type only", async () => {
    const { handlers } = setupWithClock();
    for (const slug of ["gone", "back"]) {
      const created = await handlers.createArticle(web, {
        type: "blog",
        slug,
        title: `Old ${slug}`,
      });
      const renamed = await handlers.updateArticle(web, {
        id: created.id,
        revision: created.revision,
        title: `Last ${slug}`,
      });
      await handlers.discardDraft(web, { id: created.id, revision: renamed.revision });
    }
    await handlers.createArticle(web, { type: "blog", slug: "back" });
    const edited = await saveBodies(handlers, PUBLISHED_ID, ["Edit."]);
    await handlers.discardDraft(web, { id: PUBLISHED_ID, revision: edited.revision });

    const removed = await handlers.listArticles(web, { removed: true, limit: 20 });
    const byKeyword = await handlers.listArticles(web, {
      removed: true,
      query: "last",
      status: "published",
      hasDraft: true,
      tag: "unused",
      limit: 20,
    });
    const byType = await handlers.listArticles(web, { removed: true, type: "product", limit: 20 });

    expect(
      removed.items.map(({ id, title, hasDraft, onMain }) => ({ id, title, hasDraft, onMain })),
    ).toEqual([{ id: "blog/gone.md", title: "Last gone", hasDraft: false, onMain: false }]);
    expect(byKeyword.items.map((item) => item.id)).toEqual(["blog/gone.md"]);
    expect(byType.items).toEqual([]);
  });

  it("starts a new draft for a published article whose draft was discarded", async () => {
    const { handlers } = setup();
    const draft = await editPublished(handlers, "Wanted after all.");
    await handlers.discardDraft(web, { id: PUBLISHED_ID, revision: draft.revision });
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const restored = await handlers.restoreVersion(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
      commit: draft.revision.slice("v1:d:".length),
    });

    expect(restored).toMatchObject({ body: "Wanted after all.", hasDraft: true });
    const edited = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: restored.revision,
      body: "Changed my mind.",
    });
    const commit = draft.revision.slice("v1:d:".length);
    const restoredAgain = await handlers.restoreVersion(web, {
      id: PUBLISHED_ID,
      revision: edited.revision,
      commit,
    });
    expect(restoredAgain.body).toBe("Wanted after all.");
    const versions = await handlers.listVersions(web, { id: PUBLISHED_ID });
    expect(versions.slice(0, 3).map((version) => version.restoredFrom)).toEqual([
      commit,
      null,
      commit,
    ]);
    const lifecycles = await handlers.listHistory(web, { id: PUBLISHED_ID });
    expect(lifecycles.map((item) => item.state)).toEqual(["editing", "discarded"]);
  });

  it("brings back a removed article under its ID", async () => {
    const { handlers } = setup();
    const commit = await discardedFresh(handlers);

    const restored = await handlers.restoreVersion(web, {
      id: "blog/fresh.md",
      revision: null,
      commit,
    });

    expect(restored).toMatchObject({
      id: "blog/fresh.md",
      slug: "fresh",
      status: "draft",
      body: "Old.",
    });
    const removed = await handlers.listArticles(web, { removed: true, limit: 20 });
    expect(removed.items).toEqual([]);
  });

  it("restores a version without publishedOnce onto a draft-only article that carries it", async () => {
    const { handlers } = setup();
    const created = await handlers.createArticle(web, { type: "blog", slug: "fresh" });
    const commit = created.revision.slice("v1:d:".length);
    const marked = await handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      frontmatterRaw: `${created.frontmatterRaw}publishedOnce: true\n`,
    });

    const restored = await handlers.restoreVersion(web, {
      id: created.id,
      revision: marked.revision,
      commit,
    });

    expect(restored).toMatchObject({ status: "draft", hasDraft: true, onMain: false });
    expect(restored.frontmatterRaw).not.toContain("publishedOnce");
  });

  it("does not overwrite an article recreated under the removed ID", async () => {
    const { handlers } = setup();
    const commit = await discardedFresh(handlers);
    await handlers.createArticle(web, { type: "blog", slug: "fresh", body: "New." });

    const error = await rejectionOf(
      handlers.restoreVersion(web, { id: "blog/fresh.md", revision: null, commit }),
    );

    expect(error.code).toBe("REVISION_CONFLICT");
    expect((await handlers.getArticle(web, { id: "blog/fresh.md", ref: "draft" })).body).toBe(
      "New.",
    );
  });

  it("refuses a revision that moved on, and an article removed meanwhile", async () => {
    const { handlers } = setup();
    const commit = await discardedFresh(handlers);
    const edited = await editPublished(handlers, "Moved.");
    const publishedVersion = edited.revision.slice("v1:d:".length);

    const moved = await rejectionOf(
      handlers.restoreVersion(web, { id: PUBLISHED_ID, revision: "old", commit: publishedVersion }),
    );
    const gone = await rejectionOf(
      handlers.restoreVersion(web, { id: "blog/fresh.md", revision: "old", commit }),
    );

    expect([moved.code, gone.code]).toEqual(["REVISION_CONFLICT", "NOT_FOUND"]);
  });

  it("publishes with a draft: updates main, closes draft, keeps final draft in history, allows next edit", async () => {
    const { github, handlers } = setupWithClock();
    const draft = await editPublished(handlers, "Published draft.\n");

    const result = await handlers.publishArticle(web, {
      id: PUBLISHED_ID,
      revision: draft.revision,
    });
    expect(result.status).toBe("published");
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toContain("Published draft.\n");

    const after = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    expect(after.hasDraft).toBe(false);
    expect(after.ref).toBe("main");
    expect(after.body).toBe("Published draft.\n");

    const [lifecycle] = await handlers.listHistory(web, { id: PUBLISHED_ID });
    expect(lifecycle?.state).toBe("discarded");
    expect(github.messageAt(result.commitSha)).toContain(lifecycle?.lifecycleId);
    const versions = await handlers.listVersions(web, {
      id: PUBLISHED_ID,
      lifecycle: lifecycle?.lifecycleId ?? undefined,
    });
    const latest = await handlers.getVersion(web, {
      id: PUBLISHED_ID,
      commit: versions[0]?.commit ?? "",
    });
    expect(latest.body).toBe("Published draft.\n");

    const nextEdit = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: after.revision,
      body: "Follow-up edit.\n",
    });
    expect(nextEdit.hasDraft).toBe(true);
    expect(nextEdit.body).toBe("Follow-up edit.\n");
  });

  it("publishes without a draft: updates main, adds no history, allows next edit", async () => {
    const { github, handlers } = setupWithClock();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const result = await handlers.publishArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
    });
    expect(result.status).toBe("published");
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toContain("Hello body.\n");
    expect(await handlers.listHistory(web, { id: PUBLISHED_ID })).toEqual([]);

    const after = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const nextEdit = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: after.revision,
      body: "Edited after publish.\n",
    });
    expect(nextEdit.hasDraft).toBe(true);
  });

  it.each([false, true])(
    "deletes an article (withDraft=%s), lists it under removed, and restores its text",
    async (withDraft) => {
      const { github, handlers } = setupWithClock();
      const target = withDraft
        ? await editPublished(handlers, "Draft before delete.\n")
        : await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
      const expectedBody = withDraft ? "Draft before delete.\n" : "Hello body.\n";

      await handlers.deleteArticle(web, { id: PUBLISHED_ID, revision: target.revision });

      expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toBeUndefined();
      const removed = await handlers.listArticles(web, { removed: true, limit: 20 });
      expect(removed.items.map((item) => item.id)).toEqual([PUBLISHED_ID]);

      const [lifecycle] = await handlers.listHistory(web, { id: PUBLISHED_ID });
      expect(lifecycle?.state).toBe("discarded");
      const [latestVersion] = await handlers.listVersions(web, {
        id: PUBLISHED_ID,
        lifecycle: lifecycle?.lifecycleId ?? undefined,
      });
      const restored = await handlers.restoreVersion(web, {
        id: PUBLISHED_ID,
        revision: null,
        commit: latestVersion?.commit ?? "",
      });
      expect(restored.body).toBe(expectedBody);
      expect(restored.onMain).toBe(false);
    },
  );

  it("rejects publish with 409 without changing main when another file advances main", async () => {
    const { github, handlers } = setupWithClock();
    const draft = await editPublished(handlers, "Mine.\n");
    const otherOid = await github.createCommit({
      parentOid: github.refs.get("refs/heads/main") ?? null,
      message: "Other article",
      files: [{ path: "blog/other.md", text: "---\ntitle: Other\nslug: other\n---\n" }],
    });
    github.faults.push((fake) => {
      fake.refs.set("refs/heads/main", otherOid);
    });

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: PUBLISHED_ID, revision: draft.revision }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(github.refs.get("refs/heads/main")).toBe(otherOid);
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toContain("Hello body.\n");
    expect((await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" })).body).toBe(
      "Mine.\n",
    );
  });

  it("returns success when updateRefs applies to main but loses its response", async () => {
    const { github, handlers } = createHandlers(
      kind,
      { [PUBLISHED_ID]: PUBLISHED_FILE },
      { sleep: async () => {} },
    );
    const draft = await editPublished(handlers, "Landed.\n");
    github.faults.push("lose-response");

    const result = await handlers.publishArticle(web, {
      id: PUBLISHED_ID,
      revision: draft.revision,
    });

    expect(result.status).toBe("published");
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toContain("Landed.\n");
    expect((await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" })).hasDraft).toBe(
      false,
    );
  });
});
