import { generateKeyPairSync } from "node:crypto";
import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { splitArticleFile, joinArticleFile } from "@/server/articles";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { createHttpGitHubGateway, loadGitHubAppConfigFromEnv } from "@/server/github/http-gateway";
import { draftRefName, historyRefPrefix } from "@/server/github/ref-names";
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

function setup() {
  const github = new FakeGitHub({ [PUBLISHED_ID]: PUBLISHED_FILE, "README.md": "not an article" });
  const sleeps: number[] = [];
  const handlers = createGitHubArticleHandlers(github, {
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { github, handlers, sleeps };
}

async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as CmsApiHttpError;
}

describe("articles on GitHub", () => {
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
    });
    expect(items[0]?.revision).toMatch(/^v1:m:/);
  });

  it("creates a new article as a draft branch that starts with its lifecycle commit", async () => {
    const { github, handlers } = setup();

    const created = await handlers.createArticle(cli, { type: "blog", slug: "fresh" });

    const headOid = github.refs.get(draftRefName("blog/fresh.md")) ?? "";
    expect(created.revision).toBe(`v1:d:${headOid}`);
    expect(github.messageAt(headOid)).toContain("CMS-Actor: cli");

    const lifecycleOid = github.parentOf(headOid) ?? "";
    expect(github.messageAt(lifecycleOid)).toMatch(/^CMS-Lifecycle: \S+$/m);
    expect(github.parentOf(lifecycleOid)).toBe(github.refs.get("refs/heads/main"));
    expect(github.fileAt("refs/heads/main", "blog/fresh.md")).toBeUndefined();

    const listed = await handlers.getArticle(web, { id: "blog/fresh.md", ref: "draft" });
    expect(listed).toMatchObject({ status: "draft", hasDraft: true, updatedBy: "cli" });
    expect(listed.revision).toBe(created.revision);
  });

  it("starts a draft from main on the first real edit and leaves main untouched", async () => {
    const { github, handlers } = setup();
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const saved = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: original.revision,
      body: "Edited body.\n",
    });

    expect(saved).toMatchObject({ hasDraft: true, status: "published", ref: "draft" });
    expect(github.fileAt(draftRefName(PUBLISHED_ID), PUBLISHED_ID)).toBe(
      joinArticleFile(original.frontmatterRaw, "Edited body.\n"),
    );
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toBe(PUBLISHED_FILE);
    // Two commits: the empty lifecycle commit, then the edit.
    expect(github.createdCommits).toBe(2);
  });

  it("keeps saving onto the same draft with the revision each save returns", async () => {
    const { github, handlers } = setup();
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const first = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: original.revision,
      body: "One.\n",
    });
    const second = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: first.revision,
      body: "Two.\n",
    });

    expect(second.revision).not.toBe(first.revision);
    expect(github.fileAt(draftRefName(PUBLISHED_ID), PUBLISHED_ID)).toContain("Two.\n");
    expect(github.createdCommits).toBe(3);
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

  it("refuses a revision from an earlier draft lifecycle even when the text matches", async () => {
    const { github, handlers } = setup();
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const oldDraft = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: original.revision,
      body: "Same.\n",
    });

    // The draft is closed (as publishing or discarding will do) and started again with the same text.
    github.refs.delete(draftRefName(PUBLISHED_ID));
    await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: original.revision,
      body: "Same.\n",
    });

    const error = await rejectionOf(
      handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: oldDraft.revision,
        body: "Late.\n",
      }),
    );
    expect(error.code).toBe("REVISION_CONFLICT");
  });

  it("checks the revision but commits nothing when a save changes nothing", async () => {
    const { github, handlers } = setup();
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const saved = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: original.revision,
      body: original.body,
    });

    expect(saved.revision).toBe(original.revision);
    expect(github.createdCommits).toBe(0);
    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(false);

    const stale = await rejectionOf(
      handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: "v1:m:stale",
        body: original.body,
      }),
    );
    expect(stale.code).toBe("REVISION_CONFLICT");
  });

  it("treats a save whose answer was lost as saved", async () => {
    const { github, handlers } = setup();
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    github.faults.push("lose-response");

    const saved = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: original.revision,
      body: "Saved anyway.\n",
    });

    expect(saved.revision).toBe(`v1:d:${github.refs.get(draftRefName(PUBLISHED_ID))}`);
  });

  it("reports a conflict without retrying when the draft moved during the save", async () => {
    const { github, handlers, sleeps } = setup();
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    github.faults.push((fake) => {
      fake.refs.set(draftRefName(PUBLISHED_ID), fake.refs.get("refs/heads/main") ?? "");
    });

    const error = await rejectionOf(
      handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: original.revision,
        body: "Mine.\n",
      }),
    );

    expect(error.code).toBe("REVISION_CONFLICT");
    expect(sleeps).toEqual([]);
  });

  it("retries twice when GitHub keeps refusing an unchanged ref, then reports it unavailable", async () => {
    const { github, handlers, sleeps } = setup();
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    github.faults.push("refuse", "refuse", "refuse");

    const error = await rejectionOf(
      handlers.updateArticle(web, {
        id: PUBLISHED_ID,
        revision: original.revision,
        body: "Mine.\n",
      }),
    );

    expect(error.status).toBe(503);
    expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(sleeps).toEqual([1000, 2000]);
    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(false);
  });

  it("succeeds when a refusal clears up within the retries", async () => {
    const { github, handlers } = setup();
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    github.faults.push("refuse");

    const saved = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: original.revision,
      body: "Second try.\n",
    });

    expect(github.fileAt(draftRefName(PUBLISHED_ID), PUBLISHED_ID)).toContain("Second try.\n");
    expect(saved.hasDraft).toBe(true);
  });

  it("answers a field edit on frontmatter that is not key: value pairs with 422", async () => {
    const github = new FakeGitHub({ "blog/odd.md": "---\njust a string\n---\nBody\n" });
    const handlers = createGitHubArticleHandlers(github);
    const odd = await handlers.getArticle(web, { id: "blog/odd.md", ref: "draft" });

    const error = await rejectionOf(
      handlers.updateArticle(web, { id: "blog/odd.md", revision: odd.revision, title: "New" }),
    );

    expect(error.status).toBe(422);
    expect(error.code).toBe("INVALID_FRONTMATTER");
  });

  it("does not publish to GitHub before Phase 5", async () => {
    const { handlers } = setup();

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: PUBLISHED_ID, revision: "v1:m:x" }),
    );

    expect(error.status).toBe(501);
  });

  it("reads sync state from main and managed draft refs without reading article bodies", async () => {
    const { github, handlers } = setup();
    const initial = await handlers.getSyncState(web);
    expect(initial).toEqual({
      mainVersion: github.refs.get("refs/heads/main"),
      drafts: {},
    });

    const created = await handlers.createArticle(web, { type: "blog", slug: "fresh" });
    // Unmanaged draft ref (outside blog/, product/, managed pages) must be ignored.
    github.refs.set("refs/heads/draft/notes/ignore.md", github.refs.get("refs/heads/main") ?? "");

    const afterCreate = await handlers.getSyncState(web);
    expect(afterCreate).toEqual({
      mainVersion: github.refs.get("refs/heads/main"),
      drafts: { "blog/fresh.md": created.revision },
    });

    const beforeReads = github.bodyReads;
    const updated = await handlers.updateArticle(web, {
      id: "blog/fresh.md",
      revision: created.revision,
      body: "Updated body.\n",
    });
    expect(github.bodyReads).toBe(beforeReads + 1); // only updateArticle's loadOne readFiles

    const afterUpdate = await handlers.getSyncState(web);
    expect(github.bodyReads).toBe(beforeReads + 1);
    expect(afterUpdate.drafts["blog/fresh.md"]).toBe(updated.revision);
  });

  it("reports UPSTREAM_MISCONFIGURED from getSyncState when main branch is missing", async () => {
    const { github, handlers } = setup();
    github.refs.delete("refs/heads/main");

    const error = await rejectionOf(handlers.getSyncState(web));

    expect(error.status).toBe(500);
    expect(error.code).toBe("UPSTREAM_MISCONFIGURED");
  });
});

describe("discarding a draft on GitHub", () => {
  async function editPublished(handlers: ReturnType<typeof setup>["handlers"], body: string) {
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    return handlers.updateArticle(web, { id: PUBLISHED_ID, revision: main.revision, body });
  }

  it("keeps the edits in a history ref named after the lifecycle and reopens the published text", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "Unwanted edit.");
    const headOid = github.refs.get(draftRefName(PUBLISHED_ID)) ?? "";

    const result = await handlers.discardDraft(web, { id: PUBLISHED_ID, revision: draft.revision });

    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(false);
    const lifecycleOid = github.parentOf(headOid) ?? "";
    expect(github.messageAt(lifecycleOid)).toContain(`CMS-Lifecycle: ${result.lifecycleId}`);
    expect(github.refs.get(`${historyRefPrefix(PUBLISHED_ID)}${result.lifecycleId}`)).toBe(headOid);
    expect(result.article).toMatchObject({ hasDraft: false, body: "Hello body.\n", ref: "main" });

    const reopened = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    expect(reopened.revision).toBe(result.article?.revision);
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

  it("refuses a discard based on a revision another device has moved past", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "First.");
    await handlers.updateArticle(cli, {
      id: PUBLISHED_ID,
      revision: draft.revision,
      body: "Newer.",
    });

    const error = await rejectionOf(
      handlers.discardDraft(web, { id: PUBLISHED_ID, revision: draft.revision }),
    );

    expect(error.code).toBe("REVISION_CONFLICT");
    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(true);
    expect(await github.listRefs("refs/history/")).toEqual([]);
  });

  it("answers NO_DRAFT for an article that only exists on main", async () => {
    const { handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const error = await rejectionOf(
      handlers.discardDraft(web, { id: PUBLISHED_ID, revision: main.revision }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("NO_DRAFT");
  });

  it("closes both refs or neither when the draft moves during the discard", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "First.");
    github.faults.push((fake) => {
      fake.refs.set(draftRefName(PUBLISHED_ID), "f".repeat(40));
    });

    const error = await rejectionOf(
      handlers.discardDraft(web, { id: PUBLISHED_ID, revision: draft.revision }),
    );

    expect(error.code).toBe("REVISION_CONFLICT");
    expect(await github.listRefs("refs/history/")).toEqual([]);
  });

  it("treats a discard whose answer was lost as done", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "First.");
    github.faults.push("lose-response");

    const result = await handlers.discardDraft(web, { id: PUBLISHED_ID, revision: draft.revision });

    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(false);
    expect(await github.listRefs(historyRefPrefix(PUBLISHED_ID))).toHaveLength(1);
    expect(result.article?.hasDraft).toBe(false);
  });

  it("gives a draft made outside the CMS a lifecycle marker on top of its head", async () => {
    const { github, handlers } = setup();
    const mainOid = github.refs.get("refs/heads/main") ?? "";
    const handMade = await github.createCommit({
      parentOid: mainOid,
      message: "Edited by hand",
      files: [{ path: PUBLISHED_ID, text: "---\ntitle: Hello\nslug: hello\n---\nBy hand.\n" }],
    });
    github.refs.set(draftRefName(PUBLISHED_ID), handMade);

    const result = await handlers.discardDraft(web, {
      id: PUBLISHED_ID,
      revision: `v1:d:${handMade}`,
    });

    const historyOid = github.refs.get(`${historyRefPrefix(PUBLISHED_ID)}${result.lifecycleId}`);
    expect(github.parentOf(historyOid ?? "")).toBe(handMade);
    expect(github.messageAt(historyOid ?? "")).toContain(`CMS-Lifecycle: ${result.lifecycleId}`);
  });

  it("answers NO_DRAFT rather than a conflict when a main-only article is sent a stale revision", async () => {
    const { handlers } = setup();

    const error = await rejectionOf(
      handlers.discardDraft(web, { id: PUBLISHED_ID, revision: "v1:d:stale" }),
    );

    expect(error.code).toBe("NO_DRAFT");
  });

  it("names the history after the lifecycle every save of the draft carries", async () => {
    const { github, handlers } = setup();
    const first = await editPublished(handlers, "First.");
    const second = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: first.revision,
      body: "Second.",
    });
    const headOid = github.refs.get(draftRefName(PUBLISHED_ID)) ?? "";

    const result = await handlers.discardDraft(web, {
      id: PUBLISHED_ID,
      revision: second.revision,
    });

    expect(github.messageAt(headOid)).toContain(`CMS-Lifecycle: ${result.lifecycleId}`);
    expect(github.messageAt(github.parentOf(headOid) ?? "")).toContain(
      `CMS-Lifecycle: ${result.lifecycleId}`,
    );
  });
});

describe("article files", () => {
  it("split at the frontmatter fences and join back byte for byte", () => {
    const parts = splitArticleFile(PUBLISHED_FILE);

    expect(parts.body).toBe("Hello body.\n");
    expect(joinArticleFile(parts.frontmatterRaw, parts.body)).toBe(PUBLISHED_FILE);
  });

  it("read the frontmatter of a CRLF file instead of treating it as body", () => {
    const parts = splitArticleFile(PUBLISHED_FILE.replace(/\n/g, "\r\n"));

    expect(parts.body).toBe("Hello body.\n");
    expect(parts.frontmatterRaw).toContain("title: Hello\n");
  });

  it("read a frontmatter-only file that ends at the closing fence", () => {
    expect(splitArticleFile("---\ntitle: a\n---")).toEqual({
      frontmatterRaw: "title: a\n",
      body: "",
    });
  });

  it("keep a file without frontmatter as body only", () => {
    const text = "# No fences\n\n---\nnot frontmatter\n";

    expect(splitArticleFile(text)).toEqual({ frontmatterRaw: "", body: text });
    expect(joinArticleFile("", text)).toBe(text);
  });
});

describe("choosing the article store from the environment", () => {
  const full = {
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: "key",
    GITHUB_CONTENT_OWNER: "owner",
    GITHUB_CONTENT_REPO: "repo",
  };

  it("uses the mock when no GitHub variable is set", () => {
    expect(loadGitHubAppConfigFromEnv({})).toBeNull();
  });

  it("uses GitHub when every variable is set", () => {
    expect(loadGitHubAppConfigFromEnv(full)).toEqual({
      appId: "1",
      privateKey: "key",
      owner: "owner",
      repo: "repo",
    });
  });

  it("refuses a partial setup instead of silently saving to the mock", () => {
    const { GITHUB_CONTENT_REPO: _missing, ...partial } = full;

    expect(() => loadGitHubAppConfigFromEnv(partial)).toThrow(
      expect.objectContaining({ status: 500, code: "UPSTREAM_MISCONFIGURED" }),
    );
  });
});

describe("http gateway sync state", () => {
  it("paginates draft refs via GraphQL and joins prefix and name", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });

    const cursors: Array<string | null> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/installation")) {
        return new Response(JSON.stringify({ id: 42 }), { status: 200 });
      }
      if (url.endsWith("/access_tokens")) {
        return new Response(
          JSON.stringify({ token: "inst-token", expires_at: "2099-01-01T00:00:00Z" }),
          { status: 200 },
        );
      }
      if (url.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body)) as {
          query: string;
          variables: { after?: string | null };
        };
        const after = body.variables.after ?? null;
        cursors.push(after);
        expect(body.query).not.toContain("qualifiedName\n");
        if (after === null) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  main: { target: { oid: "main-1" } },
                  drafts: {
                    pageInfo: { hasNextPage: true, endCursor: "c1" },
                    nodes: [
                      {
                        prefix: "refs/heads/draft/",
                        name: "blog/a.md",
                        target: { oid: "draft-a" },
                      },
                    ],
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                main: { target: { oid: "main-1" } },
                drafts: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      prefix: "refs/heads/draft/",
                      name: "blog/b.md",
                      target: { oid: "draft-b" },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const gateway = createHttpGitHubGateway(
      { appId: "1", privateKey, owner: "owner", repo: "repo" },
      fetchMock,
    );

    const state = await gateway.readSyncState();
    expect(cursors).toEqual([null, "c1"]);
    expect(state).toEqual({
      mainOid: "main-1",
      draftRefs: [
        { name: "refs/heads/draft/blog/a.md", oid: "draft-a" },
        { name: "refs/heads/draft/blog/b.md", oid: "draft-b" },
      ],
    });
  });
});
