// Runs the GitHub store against a real test repository, never portfolio-content.
// Skipped unless the PoC credentials are passed in, e.g. through `op run --env-file=.env`.
// Owner, repository and key are never printed: this repository is public.
import { createPrivateKey } from "node:crypto";
import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { createHttpGitHubGateway } from "@/server/github/http-gateway";
import { draftRefName, historyRefPrefix, ZERO_OID } from "@/server/github/ref-names";

const env = process.env;
const configured = Boolean(
  env.POC_GITHUB_APP_ID && env.POC_GITHUB_APP_KEY && env.POC_GITHUB_OWNER && env.POC_GITHUB_REPO,
);

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

function connect() {
  return createHttpGitHubGateway({
    appId: env.POC_GITHUB_APP_ID ?? "",
    // GitHub issues PKCS#1; the Worker reads PKCS#8, so convert here as an operator would once.
    privateKey: createPrivateKey(env.POC_GITHUB_APP_KEY ?? "")
      .export({ type: "pkcs8", format: "pem" })
      .toString(),
    owner: env.POC_GITHUB_OWNER ?? "",
    repo: env.POC_GITHUB_REPO ?? "",
  });
}

describe.skipIf(!configured)("articles on a real GitHub test repository", () => {
  it("creates, lists, saves and refuses stale saves", { timeout: 120_000 }, async () => {
    const gateway = connect();
    const handlers = createGitHubArticleHandlers(gateway);
    const slug = `cms-it-${Date.now()}`;
    const id = `blog/${slug}.md`;

    try {
      const created = await handlers.createArticle(web, {
        type: "blog",
        slug,
        body: "Body 日本語\n",
      });
      const initialSync = await handlers.getSyncState(web);
      expect(initialSync.drafts[id]).toBe(created.revision);

      const listed = await handlers.listArticles(web, { query: slug, limit: 20 });
      expect(listed.items.map((item) => item.id)).toEqual([id]);

      const fetched = await handlers.getArticle(web, { id, ref: "draft" });
      expect(fetched).toMatchObject({ revision: created.revision, body: "Body 日本語\n" });

      const saved = await handlers.updateArticle(web, {
        id,
        revision: created.revision,
        body: "Second\n",
      });
      expect(saved.revision).not.toBe(created.revision);
      expect((await handlers.getSyncState(web)).drafts[id]).toBe(saved.revision);

      const unchanged = await handlers.updateArticle(web, {
        id,
        revision: saved.revision,
        body: "Second\n",
      });
      expect(unchanged.revision).toBe(saved.revision);

      const stale = (await handlers
        .updateArticle(web, { id, revision: created.revision, body: "Stale\n" })
        .catch((error: unknown) => error)) as CmsApiHttpError;
      expect(stale.code).toBe("REVISION_CONFLICT");
    } finally {
      const head = await gateway.readRef(draftRefName(id));
      if (head) {
        await gateway.updateRefs([{ name: draftRefName(id), beforeOid: head, afterOid: ZERO_OID }]);
      }
    }
  });

  // ADR-061: history refs are read over REST, and their commits through the same
  // GraphQL `object(oid:)` lookup as drafts. This checks both reach a discarded lifecycle.
  it("reads a discarded draft back from its history", { timeout: 180_000 }, async () => {
    const gateway = connect();
    const handlers = createGitHubArticleHandlers(gateway);
    const slug = `cms-it-history-${Date.now()}`;
    const id = `blog/${slug}.md`;

    try {
      const created = await handlers.createArticle(web, { type: "blog", slug, body: "One\n" });
      const saved = await handlers.updateArticle(web, {
        id,
        revision: created.revision,
        body: "Two\n",
      });
      const closed = await handlers.discardDraft(web, { id, revision: saved.revision });

      const lifecycles = await handlers.listHistory(web, { id });
      expect(lifecycles).toEqual([
        { lifecycleId: closed.lifecycleId, state: "discarded", startedAt: expect.any(String) },
      ]);

      const versions = await handlers.listVersions(web, { id, lifecycle: closed.lifecycleId });
      expect(versions).toHaveLength(2);
      const latest = await handlers.getVersion(web, { id, commit: versions[0]?.commit ?? "" });
      expect(latest.body).toBe("Two\n");

      const started = Date.now();
      const removed = await handlers.listArticles(web, { removed: true, limit: 100 });
      // Counts only: the repository name stays out of the log.
      console.info(`removed list: ${removed.meta.total} articles in ${Date.now() - started} ms`);
      expect(removed.items.map((item) => item.id)).toContain(id);

      const restored = await handlers.restoreVersion(web, {
        id,
        revision: null,
        commit: versions[1]?.commit ?? "",
      });
      expect(restored.body).toBe("One\n");
      expect(await handlers.getArticle(web, { id, ref: "draft" })).toMatchObject({
        revision: restored.revision,
        body: "One\n",
      });
    } finally {
      const refs = [
        ...(await gateway.listRefs(historyRefPrefix(id))),
        ...(await gateway.listRefs(draftRefName(id))),
      ];
      if (refs.length > 0) {
        await gateway.updateRefs(
          refs.map((ref) => ({ name: ref.name, beforeOid: ref.oid, afterOid: ZERO_OID })),
        );
      }
    }
  });
});
