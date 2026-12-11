import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import type { WorkflowRunInfo } from "@/server/github/gateway";
import { createInMemoryAssetIndex } from "@/server/r2/asset-manager";
import { copyPublicationAssets, referencedAssetKeys } from "@/server/r2/publication-assets";
import type { ReservationResult } from "@/server/r2/write-ledger";
import { FakeAssetBucket, fakeReserve, webpBytes } from "./fake-asset-bucket";
import { FakeGitHub } from "./fake-github";
import { sha256Hex } from "./test-utils";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };
const ASSET_KEY = "assets/post-1700000000000.webp";

async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as CmsApiHttpError;
}

/**
 * A GitHub store whose draft-only article references one asset, with the
 * draft and public buckets as fakes (ADR-083). `withPublic: false` leaves
 * the public bucket unconfigured, like a deployment before Phase 6.
 */
async function setup(options: { withPublic?: boolean; reserve?: ReservationResult | Error } = {}) {
  const github = new FakeGitHub({});
  const draftBucket = new FakeAssetBucket();
  const publicBucket = new FakeAssetBucket();
  const reserve = fakeReserve(options.reserve ?? { ok: true, reservationId: 1 });
  const assetIndex = createInMemoryAssetIndex();
  const handlers = createGitHubArticleHandlers(github, {
    sleep: async () => {},
    assetUpload: {
      bucket: draftBucket,
      publicBucket: options.withPublic === false ? undefined : publicBucket,
      reserveR2Write: reserve.reserveR2Write,
      assetIndex,
    },
  });

  const created = await handlers.createArticle(web, {
    type: "blog",
    slug: "post",
    title: "Post",
    category: "tech",
  });
  const article = await handlers.updateArticle(web, {
    id: created.id,
    revision: created.revision,
    body: `![[${ASSET_KEY}]]\n`,
  });

  return { github, handlers, draftBucket, publicBucket, reserve, assetIndex, article };
}

async function seedDraftBucket(bucket: FakeAssetBucket) {
  const bytes = webpBytes("published-image");
  const sha256 = await sha256Hex(bytes);
  bucket.seed(ASSET_KEY, bytes, { sha256 }, "image/webp");
  return { bytes, sha256 };
}

describe("copying referenced assets on publish", () => {
  it("copies a draft-only asset public with its SHA-256, indexes it, then updates main", async () => {
    const { github, handlers, draftBucket, publicBucket, reserve, assetIndex, article } =
      await setup();
    const { bytes, sha256 } = await seedDraftBucket(draftBucket);

    const result = await handlers.publishArticle(web, {
      id: article.id,
      revision: article.revision,
    });

    expect(result.commitSha).toBe(github.refs.get("refs/heads/main"));
    expect(github.fileAt("refs/heads/main", article.id)).toContain(`![[${ASSET_KEY}]]`);

    expect(publicBucket.objects.get(ASSET_KEY)?.body).toEqual(bytes);
    expect(publicBucket.customMetadataOf(ASSET_KEY)).toEqual({ sha256 });
    expect(publicBucket.puts).toHaveLength(1);
    expect(publicBucket.puts[0]?.options.onlyIf).toEqual({ etagDoesNotMatch: "*" });
    expect(publicBucket.puts[0]?.options.customMetadata).toEqual({ sha256 });
    // The body streams straight into the put, and R2 checks it against the
    // declared SHA-256 (ADR-080, ADR-083).
    expect(publicBucket.puts[0]?.value).toBeInstanceOf(ReadableStream);
    expect(publicBucket.puts[0]?.options.sha256).toBe(sha256);
    expect(reserve.calls).toEqual([{ bytes: bytes.byteLength, classAOperations: 1 }]);

    const publicIndex = await assetIndex.list({ scope: "public" });
    expect(publicIndex).toEqual([
      expect.objectContaining({
        key: ASSET_KEY,
        scope: "public",
        size: bytes.byteLength,
        contentType: "image/webp",
      }),
    ]);
  });

  it("copies an image referenced only by a product thumbnail", async () => {
    const draftBucket = new FakeAssetBucket();
    const publicBucket = new FakeAssetBucket();
    const reserve = fakeReserve();
    const { bytes, sha256 } = await seedDraftBucket(draftBucket);
    const article = {
      id: "product/app.md",
      body: "No image in the body.\n",
      frontmatterRaw: "thumbnail: post-1700000000000.webp\n",
    };

    const result = await copyPublicationAssets(referencedAssetKeys(article), {
      draftBucket,
      publicBucket,
      reserveR2Write: reserve.reserveR2Write,
    });

    expect(result.copied).toEqual([ASSET_KEY]);
    expect(publicBucket.objects.get(ASSET_KEY)?.body).toEqual(bytes);
    expect(publicBucket.customMetadataOf(ASSET_KEY)).toEqual({ sha256 });
    expect(reserve.calls).toEqual([{ bytes: bytes.byteLength, classAOperations: 1 }]);
  });

  it("keeps the existing draft index row when publishing records the same key public (ADR-092)", async () => {
    const { handlers, draftBucket, assetIndex, article } = await setup();
    const { bytes } = await seedDraftBucket(draftBucket);
    // The upload already indexed the key as draft; publishing copies it public
    // and records a public row, which must not overwrite the draft row.
    const draftRow = {
      key: ASSET_KEY,
      scope: "draft" as const,
      size: bytes.byteLength,
      contentType: "image/webp",
      uploadedAt: 1000,
    };
    await assetIndex.record(draftRow);

    await handlers.publishArticle(web, {
      id: article.id,
      revision: article.revision,
    });

    expect(await assetIndex.list({ scope: "draft" })).toEqual([draftRow]);
    expect(await assetIndex.list({ scope: "public" })).toEqual([
      expect.objectContaining({
        key: ASSET_KEY,
        scope: "public",
        size: bytes.byteLength,
        contentType: "image/webp",
      }),
    ]);
  });

  it("copies nothing and reserves nothing when the asset is already public", async () => {
    const { github, handlers, draftBucket, publicBucket, reserve, article } = await setup();
    await seedDraftBucket(draftBucket);
    publicBucket.seed(ASSET_KEY, webpBytes("already-public"), { sha256: "0".repeat(64) });

    const result = await handlers.publishArticle(web, {
      id: article.id,
      revision: article.revision,
    });

    expect(result.commitSha).toBe(github.refs.get("refs/heads/main"));
    expect(publicBucket.puts).toHaveLength(0);
    expect(reserve.calls).toEqual([]);
  });

  it("refuses with 422 MISSING_ASSETS and leaves main alone when the asset is in neither bucket", async () => {
    const { github, handlers, publicBucket, reserve, article } = await setup();
    const mainBefore = github.refs.get("refs/heads/main");

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: article.id, revision: article.revision }),
    );

    expect(error.status).toBe(422);
    expect(error.code).toBe("MISSING_ASSETS");
    expect(error.details).toEqual({ keys: [ASSET_KEY] });
    expect(github.refs.get("refs/heads/main")).toBe(mainBefore);
    expect(github.fileAt("refs/heads/main", article.id)).toBeUndefined();
    expect(publicBucket.puts).toHaveLength(0);
    expect(reserve.calls).toEqual([]);
  });

  it("refuses with 503 UPSTREAM_MISCONFIGURED and leaves main alone when no public bucket is configured", async () => {
    const { github, handlers, draftBucket, reserve, article } = await setup({ withPublic: false });
    await seedDraftBucket(draftBucket);
    const mainBefore = github.refs.get("refs/heads/main");

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: article.id, revision: article.revision }),
    );

    expect(error.status).toBe(503);
    expect(error.code).toBe("UPSTREAM_MISCONFIGURED");
    expect(github.refs.get("refs/heads/main")).toBe(mainBefore);
    expect(github.fileAt("refs/heads/main", article.id)).toBeUndefined();
    expect(reserve.calls).toEqual([]);
  });

  it("writes nothing and answers 503 when the reservation is refused", async () => {
    const { github, handlers, draftBucket, publicBucket, article } = await setup({
      reserve: { ok: false, reason: "storage-limit" },
    });
    await seedDraftBucket(draftBucket);
    const mainBefore = github.refs.get("refs/heads/main");

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: article.id, revision: article.revision }),
    );

    expect(error.status).toBe(503);
    expect(error.code).toBe("ASSET_STORAGE_UNAVAILABLE");
    expect(error.details).toEqual({ reason: "storage-limit" });
    expect(publicBucket.puts).toHaveLength(0);
    expect(github.refs.get("refs/heads/main")).toBe(mainBefore);
  });

  it("writes nothing and answers 503 when the reservation ledger cannot be read", async () => {
    const { github, handlers, draftBucket, publicBucket, article } = await setup({
      reserve: new Error("ledger unavailable"),
    });
    await seedDraftBucket(draftBucket);
    const mainBefore = github.refs.get("refs/heads/main");

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: article.id, revision: article.revision }),
    );

    expect(error.status).toBe(503);
    expect(error.code).toBe("ASSET_STORAGE_UNAVAILABLE");
    expect(error.details).toEqual({ reason: "usage-unavailable" });
    expect(publicBucket.puts).toHaveLength(0);
    expect(github.refs.get("refs/heads/main")).toBe(mainBefore);
  });

  it("answers 503 and copies nothing when the draft asset has no SHA-256 metadata", async () => {
    const { github, handlers, draftBucket, publicBucket, reserve, article } = await setup();
    draftBucket.seed(ASSET_KEY, webpBytes("unverifiable"), undefined, "image/webp");
    const mainBefore = github.refs.get("refs/heads/main");

    const error = await rejectionOf(
      handlers.publishArticle(web, { id: article.id, revision: article.revision }),
    );

    expect(error.status).toBe(503);
    expect(error.code).toBe("ASSET_STORAGE_UNAVAILABLE");
    expect(error.hint).toContain("SHA-256");
    expect(publicBucket.puts).toHaveLength(0);
    expect(reserve.calls).toEqual([]);
    expect(github.refs.get("refs/heads/main")).toBe(mainBefore);
  });

  it("reports assets to copy and missing assets in the publication check without writing", async () => {
    const { github, handlers, draftBucket, publicBucket, reserve, article } = await setup();
    await seedDraftBucket(draftBucket);
    const createdBefore = github.createdCommits;

    const check = await handlers.getPublicationCheck(web, { id: article.id });

    expect(check.assetsToCopy).toEqual([ASSET_KEY]);
    expect(check.missingAssets).toEqual([]);
    expect(publicBucket.puts).toHaveLength(0);
    expect(reserve.calls).toEqual([]);
    expect(github.createdCommits).toBe(createdBefore);
  });

  it("reports a missing asset in the publication check", async () => {
    const { handlers, article } = await setup();

    const check = await handlers.getPublicationCheck(web, { id: article.id });

    expect(check.assetsToCopy).toEqual([]);
    expect(check.missingAssets).toEqual([ASSET_KEY]);
  });

  it("publishes a reference no bucket holds when no public bucket is configured", async () => {
    // Older articles reference images in a public bucket this CMS was never
    // connected to; with no public bucket they are assumed to exist (ADR-083).
    const github = new FakeGitHub({});
    const handlers = createGitHubArticleHandlers(github, { sleep: async () => {} });
    const created = await handlers.createArticle(web, {
      type: "blog",
      slug: "legacy",
      title: "Legacy",
      category: "tech",
    });
    const article = await handlers.updateArticle(web, {
      id: created.id,
      revision: created.revision,
      body: `![[${ASSET_KEY}]]\n`,
    });

    const result = await handlers.publishArticle(web, {
      id: article.id,
      revision: article.revision,
    });

    expect(result.commitSha).toBe(github.refs.get("refs/heads/main"));
    expect(github.fileAt("refs/heads/main", article.id)).toContain(`![[${ASSET_KEY}]]`);
  });
});

describe("deploy status on GitHub", () => {
  const COMMIT_SHA = "a".repeat(40);
  const run = (overrides: Partial<WorkflowRunInfo> = {}): WorkflowRunInfo => ({
    status: "completed",
    conclusion: "success",
    htmlUrl: "https://github.com/owner/repo/actions/runs/1",
    ...overrides,
  });

  function setupRuns(runs: WorkflowRunInfo[], hidden = false) {
    const github = new FakeGitHub({});
    github.workflowRuns = runs;
    github.workflowRunsHidden = hidden;
    const handlers = createGitHubArticleHandlers(github, { sleep: async () => {} });
    return { github, handlers };
  }

  it("is pending when no run exists for the commit yet", async () => {
    const { github, handlers } = setupRuns([]);

    expect(await handlers.getDeployStatus(web, { commitSha: COMMIT_SHA })).toEqual({
      status: "pending",
      runUrl: null,
    });
    expect(github.runListCalls).toEqual([COMMIT_SHA]);
  });

  it("is pending while a run is still going", async () => {
    const { handlers } = setupRuns([run({ status: "in_progress", conclusion: null })]);

    expect(await handlers.getDeployStatus(web, { commitSha: COMMIT_SHA })).toEqual({
      status: "pending",
      runUrl: null,
    });
  });

  it("is success when every run succeeded", async () => {
    const { handlers } = setupRuns([
      run(),
      run({ htmlUrl: "https://github.com/owner/repo/actions/runs/2" }),
    ]);

    expect(await handlers.getDeployStatus(web, { commitSha: COMMIT_SHA })).toEqual({
      status: "success",
      runUrl: null,
    });
  });

  it("is failure with the first failed run's URL when a run failed", async () => {
    const failedUrl = "https://github.com/owner/repo/actions/runs/2";
    const { handlers } = setupRuns([
      run(),
      run({ conclusion: "failure", htmlUrl: failedUrl }),
      run({ conclusion: "failure", htmlUrl: "https://github.com/owner/repo/actions/runs/3" }),
    ]);

    expect(await handlers.getDeployStatus(web, { commitSha: COMMIT_SHA })).toEqual({
      status: "failure",
      runUrl: failedUrl,
    });
  });

  it("is unknown when GitHub will not show the runs", async () => {
    const { handlers } = setupRuns([run()], true);

    expect(await handlers.getDeployStatus(web, { commitSha: COMMIT_SHA })).toEqual({
      status: "unknown",
      runUrl: null,
    });
  });
});
