// Runs the GitHub store against a real test repository, never portfolio-content.
// Skipped unless the PoC credentials are passed in, e.g. through `op run --env-file=.env`.
// Owner, repository and key are never printed: this repository is public.
import { createPrivateKey } from "node:crypto";
import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { createHttpGitHubGateway } from "@/server/github/http-gateway";
import { draftRefName, ZERO_OID } from "@/server/github/ref-names";

const env = process.env;
const configured = Boolean(
  env.POC_GITHUB_APP_ID && env.POC_GITHUB_APP_KEY && env.POC_GITHUB_OWNER && env.POC_GITHUB_REPO,
);

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

describe.skipIf(!configured)("articles on a real GitHub test repository", () => {
  it("creates, lists, saves and refuses stale saves", { timeout: 120_000 }, async () => {
    const gateway = createHttpGitHubGateway({
      appId: env.POC_GITHUB_APP_ID ?? "",
      // GitHub issues PKCS#1; the Worker reads PKCS#8, so convert here as an operator would once.
      privateKey: createPrivateKey(env.POC_GITHUB_APP_KEY ?? "")
        .export({ type: "pkcs8", format: "pem" })
        .toString(),
      owner: env.POC_GITHUB_OWNER ?? "",
      repo: env.POC_GITHUB_REPO ?? "",
    });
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
});
