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
    expect(listed).toMatchObject({
      status: "draft",
      hasDraft: true,
      onMain: false,
      updatedBy: "cli",
    });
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

    expect(saved).toMatchObject({
      hasDraft: true,
      status: "published",
      onMain: true,
      ref: "draft",
    });
    expect(github.fileAt(draftRefName(PUBLISHED_ID), PUBLISHED_ID)).toBe(
      joinArticleFile(original.frontmatterRaw, "Edited body.\n"),
    );
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toBe(PUBLISHED_FILE);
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

  it("refuses a revision from an earlier draft lifecycle even when the text matches", async () => {
    const { github, handlers } = setup();
    const original = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const oldDraft = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: original.revision,
      body: "Same.\n",
    });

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

  it("reads sync state from main and managed draft refs without reading article bodies", async () => {
    const { github, handlers } = setup();
    const initial = await handlers.getSyncState(web);
    expect(initial).toEqual({
      mainVersion: github.refs.get("refs/heads/main"),
      drafts: {},
    });

    const created = await handlers.createArticle(web, { type: "blog", slug: "fresh" });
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
    expect(github.bodyReads).toBe(beforeReads + 1);

    const afterUpdate = await handlers.getSyncState(web);
    expect(github.bodyReads).toBe(beforeReads + 1);
    expect(afterUpdate.drafts["blog/fresh.md"]).toBe(updated.revision);
  });
});

describe("publishing on GitHub", () => {
  async function editPublished(handlers: ReturnType<typeof setup>["handlers"], body: string) {
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    return handlers.updateArticle(web, { id: PUBLISHED_ID, revision: main.revision, body });
  }

  async function cliSaveCommit(github: FakeGitHub, body: string) {
    const draftHead = github.refs.get(draftRefName(PUBLISHED_ID)) ?? "";
    const { frontmatterRaw } = splitArticleFile(
      github.fileAt(draftRefName(PUBLISHED_ID), PUBLISHED_ID) ?? "",
    );
    const lifecycleId = github.messageAt(draftHead).match(/CMS-Lifecycle: (\S+)/)?.[1] ?? "";
    return github.createCommit({
      parentOid: draftHead,
      message: `Update ${PUBLISHED_ID}\n\nCMS-Actor: cli\nCMS-Lifecycle: ${lifecycleId}\n`,
      files: [{ path: PUBLISHED_ID, text: joinArticleFile(frontmatterRaw, body) }],
    });
  }

  it("publishes a draft as one main commit, closes its lifecycle into history and deletes the draft ref", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "Edited body.\n");
    const draftHead = github.refs.get(draftRefName(PUBLISHED_ID)) ?? "";
    const oldMain = github.refs.get("refs/heads/main") ?? "";

    const result = await handlers.publishArticle(web, {
      id: PUBLISHED_ID,
      revision: draft.revision,
    });

    expect(result).toMatchObject({ id: PUBLISHED_ID, status: "published" });
    expect(result.commitSha).toBe(github.refs.get("refs/heads/main"));
    expect(github.parentOf(result.commitSha)).toBe(oldMain);
    expect(github.messageAt(result.commitSha)).toContain("content(blog): publish hello");
    expect(github.messageAt(result.commitSha)).toContain("CMS-Actor: web");
    expect(github.messageAt(result.commitSha)).toContain("CMS-Lifecycle:");

    const before = github.commits.get(oldMain)?.files ?? new Map();
    const after = github.commits.get(result.commitSha)?.files ?? new Map();
    const changed = [...after.keys()].filter((path) => after.get(path) !== before.get(path));
    expect(changed).toEqual([PUBLISHED_ID]);
    expect(after.get(PUBLISHED_ID)).toContain("Edited body.\n");
    expect(after.get(PUBLISHED_ID)).toContain("isPublish: true\n");
    expect(after.get(PUBLISHED_ID)).toContain("publishDate: 2026-01-02\n");
    expect(after.get(PUBLISHED_ID)).toMatch(/^updateDate: \S+$/m);

    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(false);
    const historyRefs = await github.listRefs(historyRefPrefix(PUBLISHED_ID));
    expect(historyRefs).toHaveLength(1);
    expect(historyRefs[0]?.oid).toBe(draftHead);
    expect(github.messageAt(result.commitSha)).toContain(
      `CMS-Lifecycle: ${historyRefs[0]?.name.split("/").at(-1)}`,
    );
  });

  it("publishes main alone when there is no draft", async () => {
    const { github, handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const oldMain = github.refs.get("refs/heads/main") ?? "";

    const result = await handlers.publishArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
    });

    expect(github.parentOf(result.commitSha)).toBe(oldMain);
    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(false);
    expect(await github.listRefs(historyRefPrefix(PUBLISHED_ID))).toEqual([]);
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toMatch(/^updateDate: \S+$/m);
  });

  it("does not overwrite a main that moved on another file while publishing", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "Mine.\n");
    const draftHead = github.refs.get(draftRefName(PUBLISHED_ID)) ?? "";
    const oldMain = github.refs.get("refs/heads/main") ?? "";
    const movedMain = await github.createCommit({
      parentOid: oldMain,
      message: "Someone else on main\n",
      files: [{ path: "README.md", text: "Changed elsewhere.\n" }],
    });
    github.faults.push((fake) => {
      fake.refs.set("refs/heads/main", movedMain);
    });

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: PUBLISHED_ID, revision: draft.revision }),
    );

    expect(error.code).toBe("REVISION_CONFLICT");
    expect(github.refs.get("refs/heads/main")).toBe(movedMain);
    expect(github.refs.get(draftRefName(PUBLISHED_ID))).toBe(draftHead);
    expect(await github.listRefs(historyRefPrefix(PUBLISHED_ID))).toEqual([]);
  });

  it("treats a publish whose answer was lost as published when GitHub applied it", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "Edited body.\n");
    const draftHead = github.refs.get(draftRefName(PUBLISHED_ID)) ?? "";
    github.faults.push("lose-response");

    const result = await handlers.publishArticle(web, {
      id: PUBLISHED_ID,
      revision: draft.revision,
    });

    expect(result.commitSha).toBe(github.refs.get("refs/heads/main"));
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toContain("Edited body.\n");
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toContain("isPublish: true\n");
    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(false);
    const historyRefs = await github.listRefs(historyRefPrefix(PUBLISHED_ID));
    expect(historyRefs).toHaveLength(1);
    expect(historyRefs[0]?.oid).toBe(draftHead);
  });

  it("reports 503 and changes no ref when GitHub keeps refusing a publish", async () => {
    const { github, handlers, sleeps } = setup();
    const draft = await editPublished(handlers, "Mine.\n");
    const draftHead = github.refs.get(draftRefName(PUBLISHED_ID)) ?? "";
    const oldMain = github.refs.get("refs/heads/main") ?? "";
    github.faults.push("refuse", "refuse", "refuse");

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: PUBLISHED_ID, revision: draft.revision }),
    );

    expect(error.status).toBe(503);
    expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(sleeps).toEqual([1000, 2000]);
    expect(github.refs.get("refs/heads/main")).toBe(oldMain);
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toBe(PUBLISHED_FILE);
    expect(github.refs.get(draftRefName(PUBLISHED_ID))).toBe(draftHead);
    expect(await github.listRefs(historyRefPrefix(PUBLISHED_ID))).toEqual([]);
  });

  it("answers 409 when a CLI save lands during publishing, then publishes that text on retry", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "Mine.\n");
    const oldMain = github.refs.get("refs/heads/main") ?? "";
    const cliOid = await cliSaveCommit(github, "CLI body.\n");
    github.faults.push((fake) => {
      fake.refs.set(draftRefName(PUBLISHED_ID), cliOid);
    });

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: PUBLISHED_ID, revision: draft.revision }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(github.refs.get("refs/heads/main")).toBe(oldMain);
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toBe(PUBLISHED_FILE);
    expect(github.refs.get(draftRefName(PUBLISHED_ID))).toBe(cliOid);
    expect(await github.listRefs(historyRefPrefix(PUBLISHED_ID))).toEqual([]);

    const latest = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    expect(latest).toMatchObject({
      body: "CLI body.\n",
      updatedBy: "cli",
      revision: `v1:d:${cliOid}`,
    });

    const result = await handlers.publishArticle(web, {
      id: PUBLISHED_ID,
      revision: latest.revision,
    });

    expect(result.commitSha).toBe(github.refs.get("refs/heads/main"));
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toContain("CLI body.\n");
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).not.toContain("Mine.\n");
    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(false);
    const historyRefs = await github.listRefs(historyRefPrefix(PUBLISHED_ID));
    expect(historyRefs).toHaveLength(1);
    expect(historyRefs[0]?.oid).toBe(cliOid);
  });

  it("refuses to publish a draft that fails the publish check", async () => {
    const { github, handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const draft = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
      frontmatterRaw: `${main.frontmatterRaw}careerDate: 2026-01-01\n`,
    });
    const oldMain = github.refs.get("refs/heads/main") ?? "";

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: PUBLISHED_ID, revision: draft.revision }),
    );

    expect(error.status).toBe(422);
    expect(error.code).toBe("INVALID_FRONTMATTER");
    expect(error.details?.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: "careerDate" })]),
    );
    expect(github.refs.get("refs/heads/main")).toBe(oldMain);
    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(true);
    expect(await github.listRefs(historyRefPrefix(PUBLISHED_ID))).toEqual([]);
  });

  it("reports the transition and reference warnings without writing", async () => {
    const { github, handlers } = setup();
    await editPublished(handlers, "See [[missing]].\n");
    const mainOid = github.refs.get("refs/heads/main") ?? "";
    const draftOid = github.refs.get(draftRefName(PUBLISHED_ID)) ?? "";
    const createdBefore = github.createdCommits;

    const check = await handlers.getPublicationCheck(web, { id: PUBLISHED_ID });

    expect(check.action).toBe("update");
    expect(check.frontmatterIssues).toEqual([]);
    expect(check.referenceIssues).toEqual([
      expect.objectContaining({ code: "reference.unresolved", target: "missing" }),
    ]);
    expect(github.refs.get("refs/heads/main")).toBe(mainOid);
    expect(github.refs.get(draftRefName(PUBLISHED_ID))).toBe(draftOid);
    expect(github.createdCommits).toBe(createdBefore);
  });

  it("offers the kept publishDate of an unpublished article and replaces it when asked", async () => {
    const { github, handlers } = setup();
    const live = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    await handlers.unpublishArticle(web, { id: PUBLISHED_ID, revision: live.revision });
    const unpublished = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const check = await handlers.getPublicationCheck(web, { id: PUBLISHED_ID });
    expect(check.keptPublishDate).toBe("2026-01-02");

    const result = await handlers.publishArticle(web, {
      id: PUBLISHED_ID,
      revision: unpublished.revision,
      resetPublishDate: true,
    });
    const mainText = github.fileAt("refs/heads/main", PUBLISHED_ID);
    expect(mainText).toContain("isPublish: true\n");
    expect(mainText).toContain(`publishDate: ${result.publishedAt}\n`);
  });

  it("unpublishes main and leaves the draft alone", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "Edited body.\n");
    const draftHead = github.refs.get(draftRefName(PUBLISHED_ID)) ?? "";

    const result = await handlers.unpublishArticle(web, {
      id: PUBLISHED_ID,
      revision: draft.revision,
    });

    expect(result).toMatchObject({ id: PUBLISHED_ID, status: "unpublished" });
    const mainText = github.fileAt("refs/heads/main", PUBLISHED_ID) ?? "";
    expect(mainText).toContain("isPublish: false\n");
    expect(mainText).toContain("publishDate: 2026-01-02\n");
    expect(mainText).toContain("Hello body.\n");
    expect(github.refs.get(draftRefName(PUBLISHED_ID))).toBe(draftHead);
    expect(github.fileAt(draftRefName(PUBLISHED_ID), PUBLISHED_ID)).toContain("Edited body.\n");

    const current = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    expect(current.status).toBe("unpublished");
  });

  it("answers NOT_PUBLISHED for an article that is not published on main", async () => {
    const { handlers } = setup();
    const created = await handlers.createArticle(web, { type: "blog", slug: "fresh" });

    const error = await rejectionOf(
      handlers.unpublishArticle(web, { id: created.id, revision: created.revision }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("NOT_PUBLISHED");
  });

  it("deletes a main-only article into the removed list and restores it", async () => {
    const { github, handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const oldMain = github.refs.get("refs/heads/main") ?? "";

    const result = await handlers.deleteArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
    });

    expect(github.parentOf(result.commitSha)).toBe(oldMain);
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toBeUndefined();
    const historyRefs = await github.listRefs(historyRefPrefix(PUBLISHED_ID));
    expect(historyRefs).toHaveLength(1);
    expect(github.parentOf(historyRefs[0]?.oid ?? "")).toBe(oldMain);
    expect(github.fileAt(historyRefs[0]?.name ?? "", PUBLISHED_ID)).toBe(PUBLISHED_FILE);

    const removed = await handlers.listArticles(web, { removed: true, limit: 20 });
    expect(removed.items.map((item) => item.id)).toEqual([PUBLISHED_ID]);

    const lifecycleId = historyRefs[0]?.name.split("/").at(-1) ?? "";
    const [version] = await handlers.listVersions(web, {
      id: PUBLISHED_ID,
      lifecycle: lifecycleId,
    });
    const restored = await handlers.restoreVersion(web, {
      id: PUBLISHED_ID,
      revision: null,
      commit: version?.commit ?? "",
    });
    expect(restored).toMatchObject({ body: "Hello body.\n", hasDraft: true });
  });

  it("deletes an article with a draft by closing that draft's lifecycle", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "Draft text.\n");
    const draftHead = github.refs.get(draftRefName(PUBLISHED_ID)) ?? "";

    await handlers.deleteArticle(web, { id: PUBLISHED_ID, revision: draft.revision });

    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toBeUndefined();
    expect(github.refs.has(draftRefName(PUBLISHED_ID))).toBe(false);
    const historyRefs = await github.listRefs(historyRefPrefix(PUBLISHED_ID));
    expect(historyRefs).toHaveLength(1);
    expect(historyRefs[0]?.oid).toBe(draftHead);

    const removed = await handlers.listArticles(web, { removed: true, limit: 20 });
    expect(removed.items.map((item) => item.id)).toEqual([PUBLISHED_ID]);

    const lifecycleId = historyRefs[0]?.name.split("/").at(-1) ?? "";
    const [version] = await handlers.listVersions(web, {
      id: PUBLISHED_ID,
      lifecycle: lifecycleId,
    });
    const restored = await handlers.restoreVersion(web, {
      id: PUBLISHED_ID,
      revision: null,
      commit: version?.commit ?? "",
    });
    expect(restored.body).toBe("Draft text.\n");
  });

  it("answers 409 and keeps the file on main when the draft moves during deletion", async () => {
    const { github, handlers } = setup();
    const draft = await editPublished(handlers, "Draft text.\n");
    const oldMain = github.refs.get("refs/heads/main") ?? "";
    const cliOid = await cliSaveCommit(github, "CLI text.\n");
    github.faults.push((fake) => {
      fake.refs.set(draftRefName(PUBLISHED_ID), cliOid);
    });

    const error = await rejectionOf(
      handlers.deleteArticle(web, { id: PUBLISHED_ID, revision: draft.revision }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("REVISION_CONFLICT");
    expect(github.refs.get("refs/heads/main")).toBe(oldMain);
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toBe(PUBLISHED_FILE);
    expect(github.refs.get(draftRefName(PUBLISHED_ID))).toBe(cliOid);
    expect(await github.listRefs(historyRefPrefix(PUBLISHED_ID))).toEqual([]);
  });

  it("answers NOT_ON_MAIN for a draft-only article", async () => {
    const { github, handlers } = setup();
    const created = await handlers.createArticle(web, { type: "blog", slug: "fresh" });

    const error = await rejectionOf(
      handlers.deleteArticle(web, { id: created.id, revision: created.revision }),
    );

    expect(error.status).toBe(409);
    expect(error.code).toBe("NOT_ON_MAIN");
    expect(github.refs.has(draftRefName(created.id))).toBe(true);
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

describe("article history on GitHub", () => {
  function setupWithClock() {
    const github = new FakeGitHub({ [PUBLISHED_ID]: PUBLISHED_FILE });
    let minutes = 0;
    const handlers = createGitHubArticleHandlers(github, {
      now: () => new Date(Date.UTC(2026, 11, 7, 9, minutes++)),
    });
    return { github, handlers };
  }

  async function saveBodies(
    handlers: ReturnType<typeof setupWithClock>["handlers"],
    id: string,
    bodies: string[],
  ) {
    let current = await handlers.getArticle(web, { id, ref: "draft" });
    for (const body of bodies) {
      current = await handlers.updateArticle(web, { id, revision: current.revision, body });
    }
    return current;
  }

  it("lists every save of a lifecycle newest first, back to the text it started from", async () => {
    const { github, handlers } = setupWithClock();
    await saveBodies(handlers, PUBLISHED_ID, ["One.", "Two.", "Three.", "Four."]);

    const versions = await handlers.listVersions(web, { id: PUBLISHED_ID });
    const bodies = await Promise.all(
      versions.map(async ({ commit }) => {
        const version = await handlers.getVersion(web, { id: PUBLISHED_ID, commit });
        return version.body;
      }),
    );

    expect(github.commitPageReads).toBeGreaterThan(1);
    expect(bodies).toEqual(["Four.", "Three.", "Two.", "One.", "Hello body.\n"]);
    expect(versions[0]).toMatchObject({ actor: "web", restoredFrom: null });
  });

  it("shows a draft made outside the CMS as a single version once discarded", async () => {
    const { github, handlers } = setupWithClock();
    const handMade = await github.createCommit({
      parentOid: github.refs.get("refs/heads/main") ?? "",
      message: "Edited by hand",
      files: [{ path: PUBLISHED_ID, text: "---\ntitle: Hello\n---\nBy hand.\n" }],
    });
    github.refs.set(draftRefName(PUBLISHED_ID), handMade);

    const editing = await handlers.listVersions(web, { id: PUBLISHED_ID });
    const closed = await handlers.discardDraft(web, {
      id: PUBLISHED_ID,
      revision: `v1:d:${handMade}`,
    });
    const discarded = await handlers.listVersions(web, {
      id: PUBLISHED_ID,
      lifecycle: closed.lifecycleId,
    });

    expect(editing.map((version) => version.commit)).toEqual([handMade]);
    expect(discarded).toHaveLength(1);
    const version = await handlers.getVersion(web, {
      id: PUBLISHED_ID,
      commit: discarded[0]?.commit ?? "",
    });
    expect(version.body).toBe("By hand.\n");
  });

  it("reads the actor and the restored version from each commit's trailers", async () => {
    const { github, handlers } = setupWithClock();
    const draft = await saveBodies(handlers, PUBLISHED_ID, ["One."]);
    const headOid = draft.revision.slice("v1:d:".length);
    const lifecycleId = github.messageAt(headOid).match(/CMS-Lifecycle: (\S+)/)?.[1];
    const restored = await github.createCommit({
      parentOid: headOid,
      message: `Restore\n\nCMS-Actor: cli\nCMS-Lifecycle: ${lifecycleId}\nCMS-Restored-From: ${headOid}\n`,
      files: [{ path: PUBLISHED_ID, text: PUBLISHED_FILE }],
    });
    github.refs.set(draftRefName(PUBLISHED_ID), restored);

    const [latest] = await handlers.listVersions(web, { id: PUBLISHED_ID });

    expect(latest).toMatchObject({ commit: restored, actor: "cli", restoredFrom: headOid });
  });
});

describe("restoring a version on GitHub", () => {
  const FRESH_ID = "blog/fresh.md";

  async function discardedFresh({ handlers }: ReturnType<typeof setup>) {
    const created = await handlers.createArticle(web, {
      type: "blog",
      slug: "fresh",
      body: "Old.",
    });
    const { lifecycleId } = await handlers.discardDraft(web, {
      id: FRESH_ID,
      revision: created.revision,
    });
    const [version] = await handlers.listVersions(web, { id: FRESH_ID, lifecycle: lifecycleId });
    return version?.commit ?? "";
  }

  it("saves the version on top of the draft and keeps the replaced text as a version", async () => {
    const { github, handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const one = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
      body: "One.",
    });
    const two = await handlers.updateArticle(web, {
      id: PUBLISHED_ID,
      revision: one.revision,
      body: "Two.",
      title: "Second",
    });
    const commit = one.revision.slice("v1:d:".length);

    const restored = await handlers.restoreVersion(web, {
      id: PUBLISHED_ID,
      revision: two.revision,
      commit,
    });

    expect(restored).toMatchObject({ body: "One.", title: "Hello", status: "published" });
    expect(await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" })).toMatchObject({
      revision: restored.revision,
      body: "One.",
    });
    const versions = await handlers.listVersions(web, { id: PUBLISHED_ID });
    expect(versions[0]).toMatchObject({ restoredFrom: commit });
    expect(versions[1]?.commit).toBe(two.revision.slice("v1:d:".length));
    expect(github.fileAt("refs/heads/main", PUBLISHED_ID)).toBe(PUBLISHED_FILE);
  });

  it("refuses to restore a removed article whose slug another article now uses", async () => {
    const context = setup();
    const commit = await discardedFresh(context);
    const other = await context.handlers.createArticle(web, {
      type: "blog",
      slug: "other",
      body: "Other.",
    });
    await context.handlers.updateArticle(web, {
      id: other.id,
      revision: other.revision,
      slug: "fresh",
    });
    const before = context.github.createdCommits;

    const error = await rejectionOf(
      context.handlers.restoreVersion(web, { id: FRESH_ID, revision: null, commit }),
    );

    expect(error).toMatchObject({ status: 409, code: "SLUG_ALREADY_USED" });
    expect(context.github.createdCommits).toBe(before);
    const gone = await rejectionOf(
      context.handlers.getArticle(web, { id: FRESH_ID, ref: "draft" }),
    );
    expect(gone.code).toBe("NOT_FOUND");
  });

  it("restores a deleted published article as an unpublished draft", async () => {
    const file = PUBLISHED_FILE.replace(
      "publishedOnce: true\n",
      "updateDate: 2026-02-03\npublishedOnce: true\nmodifiedDate: 2026-02-04\n",
    );
    const github = new FakeGitHub({ [PUBLISHED_ID]: file });
    const handlers = createGitHubArticleHandlers(github);
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    await handlers.deleteArticle(web, { id: PUBLISHED_ID, revision: main.revision });
    const [historyRef] = await github.listRefs(historyRefPrefix(PUBLISHED_ID));
    const lifecycleId = historyRef?.name.split("/").at(-1) ?? "";
    const [version] = await handlers.listVersions(web, {
      id: PUBLISHED_ID,
      lifecycle: lifecycleId,
    });

    const restored = await handlers.restoreVersion(web, {
      id: PUBLISHED_ID,
      revision: null,
      commit: version?.commit ?? "",
    });
    const saved = github.fileAt(draftRefName(PUBLISHED_ID), PUBLISHED_ID);

    expect(restored).toMatchObject({
      status: "draft",
      hasDraft: true,
      onMain: false,
      slug: "hello",
    });
    expect(restored.frontmatterRaw).toContain("isPublish: false\n");
    expect(restored.frontmatterRaw).toContain("publishDate:\n");
    expect(restored.frontmatterRaw).toContain("updateDate:\n");
    expect(restored.frontmatterRaw).not.toContain("publishedOnce");
    expect(restored.frontmatterRaw).not.toContain("modifiedDate");
    expect(saved).toContain("isPublish: false\n");
    expect(saved).not.toContain("publishedOnce");
  });

  it("restores a deleted fixed page without adding publication fields", async () => {
    const github = new FakeGitHub({ "about.md": "---\ntitle: About\n---\nAbout body.\n" });
    const handlers = createGitHubArticleHandlers(github);
    const main = await handlers.getArticle(web, { id: "about.md", ref: "draft" });
    await handlers.deleteArticle(web, { id: "about.md", revision: main.revision });
    const [historyRef] = await github.listRefs(historyRefPrefix("about.md"));
    const lifecycleId = historyRef?.name.split("/").at(-1) ?? "";
    const [version] = await handlers.listVersions(web, {
      id: "about.md",
      lifecycle: lifecycleId,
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

  it("refuses when the article is recreated while the restore is being written", async () => {
    const context = setup();
    const commit = await discardedFresh(context);
    const { github, handlers } = context;
    const other = github.refs.get("refs/heads/main") ?? "";
    github.faults.push((fake) => fake.refs.set(draftRefName(FRESH_ID), other));

    const error = await rejectionOf(
      handlers.restoreVersion(web, { id: FRESH_ID, revision: null, commit }),
    );

    expect(error.code).toBe("REVISION_CONFLICT");
    expect(github.refs.get(draftRefName(FRESH_ID))).toBe(other);
  });

  it("refuses a version from before the first publication and commits nothing", async () => {
    const { github, handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });
    const unpublished = await github.createCommit({
      parentOid: github.refs.get("refs/heads/main") ?? "",
      message: "Before publication\n",
      files: [{ path: PUBLISHED_ID, text: "---\ntitle: Hello\nslug: hello\n---\nEarly.\n" }],
    });
    const before = github.createdCommits;

    const error = await rejectionOf(
      handlers.restoreVersion(web, {
        id: PUBLISHED_ID,
        revision: main.revision,
        commit: unpublished,
      }),
    );

    expect(error.code).toBe("INVALID_FRONTMATTER");
    expect(github.createdCommits).toBe(before);
  });

  it("commits nothing when the version is what the article already holds", async () => {
    const { github, handlers } = setup();
    const main = await handlers.getArticle(web, { id: PUBLISHED_ID, ref: "draft" });

    const same = await handlers.restoreVersion(web, {
      id: PUBLISHED_ID,
      revision: main.revision,
      commit: github.refs.get("refs/heads/main") ?? "",
    });

    expect(same.revision).toBe(main.revision);
    expect(github.createdCommits).toBe(0);
  });

  it("keeps the text of a draft made outside the CMS listed after a restore replaces it", async () => {
    const { github, handlers } = setup();
    const mainOid = github.refs.get("refs/heads/main") ?? "";
    const handMade = await github.createCommit({
      parentOid: mainOid,
      message: "Edited by hand\n",
      files: [{ path: PUBLISHED_ID, text: PUBLISHED_FILE.replace("Hello body.", "By hand.") }],
    });
    github.refs.set(draftRefName(PUBLISHED_ID), handMade);

    await handlers.restoreVersion(web, {
      id: PUBLISHED_ID,
      revision: `v1:d:${handMade}`,
      commit: mainOid,
    });

    const versions = await handlers.listVersions(web, { id: PUBLISHED_ID });
    const bodies = await Promise.all(
      versions.map(
        async ({ commit }) => (await handlers.getVersion(web, { id: PUBLISHED_ID, commit })).body,
      ),
    );
    expect(bodies).toEqual(["Hello body.\n", "By hand.\n"]);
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

  it.each(["\n", "\r\n"])("never read a body back as frontmatter (line break %j)", (lineBreak) => {
    const body = ["---", "isPublish: true", "---", "text", ""].join(lineBreak);

    expect(splitArticleFile(joinArticleFile("", body))).toEqual({
      frontmatterRaw: "",
      body: body.replace(/\r\n/g, "\n"),
    });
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
      // As GitHub does; Workers send no User-Agent unless the gateway sets one.
      if (!new Headers(init?.headers).has("user-agent")) {
        return new Response("Request forbidden by administrative rules.", { status: 403 });
      }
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

describe("http gateway workflow runs", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

  function gatewayWithRunsFetch(
    requestedUrls: string[],
    tokenBodies: string[],
    requestAuth: Array<{ url: string; authorization: string | null }> = [],
  ) {
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      requestAuth.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      if (url.endsWith("/installation")) {
        return new Response(JSON.stringify({ id: 42 }), { status: 200 });
      }
      if (url.endsWith("/access_tokens")) {
        tokenBodies.push(String(init?.body ?? ""));
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          permissions?: Record<string, string>;
        };
        return new Response(
          JSON.stringify({
            token: body.permissions?.actions ? "actions-token" : "main-token",
            expires_at: "2099-01-01T00:00:00Z",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/git/ref/")) {
        return new Response(JSON.stringify({ ref: "refs/heads/main", object: { sha: "abc123" } }), {
          status: 200,
        });
      }
      if (url.includes("/actions/runs?head_sha=denied")) {
        return new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 });
      }
      if (url.includes("/actions/runs?head_sha=missing")) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      if (url.includes("/actions/runs?")) {
        return new Response(
          JSON.stringify({
            total_count: 2,
            workflow_runs: [
              {
                status: "completed",
                conclusion: "success",
                html_url: "https://github.com/owner/repo/actions/runs/1",
              },
              {
                status: "in_progress",
                conclusion: null,
                html_url: "https://github.com/owner/repo/actions/runs/2",
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    return createHttpGitHubGateway(
      { appId: "1", privateKey, owner: "owner", repo: "repo" },
      fetchMock,
    );
  }

  it("reads the push runs with a dedicated Actions read token and keeps the main token free of Actions (ADR-083)", async () => {
    const requestedUrls: string[] = [];
    const tokenBodies: string[] = [];
    const requestAuth: Array<{ url: string; authorization: string | null }> = [];
    const gateway = gatewayWithRunsFetch(requestedUrls, tokenBodies, requestAuth);

    const runs = await gateway.listRunsForCommit("abc123");
    expect(await gateway.readRef("refs/heads/main")).toBe("abc123");

    expect(requestedUrls).toContain(
      "https://api.github.com/repos/owner/repo/actions/runs?head_sha=abc123&event=push",
    );
    expect(runs).toEqual([
      {
        status: "completed",
        conclusion: "success",
        htmlUrl: "https://github.com/owner/repo/actions/runs/1",
      },
      {
        status: "in_progress",
        conclusion: null,
        htmlUrl: "https://github.com/owner/repo/actions/runs/2",
      },
    ]);
    // The runs read alone asked for Actions read; the main token never does,
    // or an App without the permission could not issue a token at all.
    const [actionsTokenBody, mainTokenBody] = tokenBodies.map(
      (body) =>
        JSON.parse(body) as {
          repositories: string[];
          permissions: Record<string, string>;
        },
    );
    expect(actionsTokenBody).toEqual({
      repositories: ["repo"],
      permissions: { actions: "read", metadata: "read" },
    });
    expect(mainTokenBody).toEqual({
      repositories: ["repo"],
      permissions: { contents: "write", metadata: "read" },
    });
    expect(mainTokenBody?.permissions).not.toHaveProperty("actions");

    expect(
      requestAuth.find((request) => request.url.includes("/actions/runs?"))?.authorization,
    ).toBe("Bearer actions-token");
    expect(requestAuth.find((request) => request.url.includes("/git/ref/"))?.authorization).toBe(
      "Bearer main-token",
    );
  });

  it("answers null when GitHub refuses the Actions token, and the main token still works", async () => {
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/installation")) {
        return new Response(JSON.stringify({ id: 42 }), { status: 200 });
      }
      if (url.endsWith("/access_tokens")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          permissions?: Record<string, string>;
        };
        if (body.permissions?.actions) {
          return new Response(
            JSON.stringify({ message: "App does not have the actions permission" }),
            { status: 422 },
          );
        }
        return new Response(
          JSON.stringify({ token: "main-token", expires_at: "2099-01-01T00:00:00Z" }),
          { status: 200 },
        );
      }
      if (url.includes("/git/ref/")) {
        return new Response(JSON.stringify({ ref: "refs/heads/main", object: { sha: "abc123" } }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const gateway = createHttpGitHubGateway(
      { appId: "1", privateKey, owner: "owner", repo: "repo" },
      fetchMock,
    );

    expect(await gateway.listRunsForCommit("abc123")).toBeNull();
    expect(await gateway.readRef("refs/heads/main")).toBe("abc123");
  });

  it("answers null for 403 and 404, which the deploy status reports as unknown", async () => {
    const gateway = gatewayWithRunsFetch([], []);

    expect(await gateway.listRunsForCommit("denied")).toBeNull();
    expect(await gateway.listRunsForCommit("missing")).toBeNull();
  });
});
