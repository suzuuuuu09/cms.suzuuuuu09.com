import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal, UploadAssetInput } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { draftRefName } from "@/server/github/ref-names";
import { createInMemoryAssetIndex } from "@/server/r2/asset-manager";
import { FakeAssetBucket, fakeReserve, webpBytes } from "./fake-asset-bucket";
import { FakeGitHub } from "./fake-github";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

const NOW = 1_700_000_000_000;
const ARTICLE_ID = "blog/hello.md";

function articleFile(slug: string, title: string): string {
  return `---\ntitle: ${title}\nslug: ${slug}\n---\nBody.\n`;
}

function setup(mainFiles: Record<string, string>) {
  const github = new FakeGitHub(mainFiles);
  const bucket = new FakeAssetBucket();
  const reserve = fakeReserve();
  const handlers = createGitHubArticleHandlers(github, {
    now: () => new Date(NOW),
    assetUpload: {
      bucket,
      reserveR2Write: reserve.reserveR2Write,
      randomSuffix: () => "0123abcd",
    },
  });
  return { github, bucket, reserve, handlers };
}

function uploadInput(overrides: Partial<UploadAssetInput> = {}): UploadAssetInput {
  return {
    articleId: ARTICLE_ID,
    contentType: "image/webp",
    idempotencyKey: "upload-1",
    body: webpBytes("image"),
    ...overrides,
  };
}

async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as CmsApiHttpError;
}

describe("uploading an image through the GitHub article store (ADR-068)", () => {
  it("names the asset key from the draft slug when the draft slug differs from main", async () => {
    const { github, bucket, handlers } = setup({
      [ARTICLE_ID]: articleFile("hello", "Hello"),
    });
    const draftOid = await github.createCommit({
      parentOid: github.refs.get("refs/heads/main") ?? "",
      message: "Edited by hand",
      files: [{ path: ARTICLE_ID, text: articleFile("draft-hello", "Hello draft") }],
    });
    github.refs.set(draftRefName(ARTICLE_ID), draftOid);

    const result = await handlers.uploadAsset(web, uploadInput());

    expect(result).toEqual({ key: `assets/draft-hello-${NOW}-0123abcd.webp`, created: true });
    expect(bucket.objects.has(result.key)).toBe(true);
    expect(bucket.objects.has(`assets/hello-${NOW}-0123abcd.webp`)).toBe(false);
  });

  it("names the asset key from the main slug when no draft exists", async () => {
    const { bucket, handlers } = setup({
      [ARTICLE_ID]: articleFile("hello", "Hello"),
    });

    const result = await handlers.uploadAsset(web, uploadInput());

    expect(result).toEqual({ key: `assets/hello-${NOW}-0123abcd.webp`, created: true });
    expect(bucket.objects.has(result.key)).toBe(true);
  });

  it("answers 404 and stores nothing when the article does not exist", async () => {
    const { bucket, reserve, handlers } = setup({
      [ARTICLE_ID]: articleFile("hello", "Hello"),
    });

    const error = await rejectionOf(
      handlers.uploadAsset(web, uploadInput({ articleId: "blog/missing.md" })),
    );

    expect(error.status).toBe(404);
    expect(error.code).toBe("NOT_FOUND");
    expect(reserve.calls).toEqual([]);
    expect(bucket.objects.size).toBe(0);
  });
});

describe("downloading an image through the GitHub article store (ADR-069)", () => {
  it("returns the bytes an upload through these handlers stored, with one get and no head", async () => {
    const { bucket, handlers } = setup({
      [ARTICLE_ID]: articleFile("hello", "Hello"),
    });
    const body = webpBytes("github round trip");
    const stored = await handlers.uploadAsset(web, uploadInput({ body }));
    bucket.gets.length = 0;
    bucket.heads.length = 0;

    const result = await handlers.getAsset(web, { key: stored.key });

    expect(result.contentType).toBe("image/webp");
    expect(result.etag).toBe(bucket.etagOf(stored.key));
    expect(new Uint8Array(await new Response(result.body).arrayBuffer())).toEqual(body);
    expect(bucket.gets).toEqual([stored.key]);
    expect(bucket.heads).toEqual([]);
  });

  it("answers 503 when no bucket is configured", async () => {
    const github = new FakeGitHub({ [ARTICLE_ID]: articleFile("hello", "Hello") });
    const handlers = createGitHubArticleHandlers(github, { now: () => new Date(NOW) });

    const error = await rejectionOf(handlers.getAsset(web, { key: `assets/hello-${NOW}.webp` }));

    expect(error.status).toBe(503);
    expect(error.code).toBe("ASSET_STORAGE_UNAVAILABLE");
  });
});

// Asset management through the GitHub store (ADR-072): the manager must read
// main and every draft alike, so an image referenced only on main is in use.
describe("managing assets through the GitHub article store (ADR-072)", () => {
  const KEY_A = "assets/alpha-post-1000.webp";
  const KEY_B = "assets/beta-post-2000.webp";
  const KEY_C = "assets/gamma-post-3000.webp";
  const ENTRY_A = {
    key: KEY_A,
    scope: "draft" as const,
    size: 1,
    contentType: "image/webp",
    uploadedAt: 1000,
  };
  const ENTRY_B = {
    key: KEY_B,
    scope: "draft" as const,
    size: 2,
    contentType: "image/webp",
    uploadedAt: 2000,
  };
  const ENTRY_C = {
    key: KEY_C,
    scope: "draft" as const,
    size: 3,
    contentType: "image/webp",
    uploadedAt: 3000,
  };

  async function managementSetup() {
    const mainFile = `---\ntitle: Hello\nslug: hello\n---\n![[alpha-post-1000.webp]]\n`;
    const draftFile = `---\ntitle: Hello\nslug: hello\n---\n![[beta-post-2000.webp]]\n`;
    const github = new FakeGitHub({ [ARTICLE_ID]: mainFile });
    const draftOid = await github.createCommit({
      parentOid: github.refs.get("refs/heads/main") ?? "",
      message: "Edited by hand",
      files: [{ path: ARTICLE_ID, text: draftFile }],
    });
    github.refs.set(draftRefName(ARTICLE_ID), draftOid);

    const bucket = new FakeAssetBucket();
    bucket.seed(KEY_A, "a", undefined, "image/webp", new Date(1000));
    bucket.seed(KEY_B, "bb", undefined, "image/webp", new Date(2000));
    bucket.seed(KEY_C, "ccc", undefined, "image/webp", new Date(3000));

    const assetIndex = createInMemoryAssetIndex();
    await assetIndex.record(ENTRY_A);
    await assetIndex.record(ENTRY_B);
    await assetIndex.record(ENTRY_C);

    const reserve = fakeReserve();
    const handlers = createGitHubArticleHandlers(github, {
      now: () => new Date(NOW),
      assetUpload: { bucket, reserveR2Write: reserve.reserveR2Write, assetIndex },
    });
    return { github, bucket, assetIndex, reserve, handlers };
  }

  it("excludes images referenced only on main or only in the draft from orphans, and guards their deletion", async () => {
    const { bucket, handlers } = await managementSetup();

    // A is referenced only by main, B only by the draft: neither is an orphan.
    expect(await handlers.listOrphanAssets(web)).toEqual([ENTRY_C]);

    const error = await rejectionOf(handlers.deleteAsset(web, { key: KEY_A }));
    expect(error.status).toBe(409);
    expect(error.code).toBe("ASSET_IN_USE");
    expect(error.details).toEqual({ referencedBy: [ARTICLE_ID] });
    expect(bucket.objects.has(KEY_A)).toBe(true);
    expect(bucket.deletes).toEqual([]);

    expect(await handlers.deleteAsset(web, { key: KEY_C })).toEqual({ deleted: true, key: KEY_C });
    expect(bucket.objects.has(KEY_C)).toBe(false);
    expect(bucket.deletes).toEqual([KEY_C]);
    expect((await handlers.listAssets(web, {})).map((item) => item.key)).toEqual([KEY_B, KEY_A]);
  });

  it("lists from the index and rebuilds it through the GitHub store handlers", async () => {
    const { bucket, assetIndex, reserve, handlers } = await managementSetup();
    await assetIndex.record({
      key: "assets/stale-post-9000.webp",
      scope: "draft",
      size: 9,
      contentType: "image/webp",
      uploadedAt: 9000,
    });

    expect(await handlers.listAssets(web, {})).toEqual([
      {
        key: "assets/stale-post-9000.webp",
        scope: "draft",
        size: 9,
        contentType: "image/webp",
        uploadedAt: 9000,
      },
      ENTRY_C,
      ENTRY_B,
      ENTRY_A,
    ]);

    const rebuilt = await handlers.rebuildAssetIndex(web);

    expect(rebuilt).toEqual({ scope: "draft", count: 3, pages: 1 });
    expect(reserve.calls).toEqual([{ bytes: 0, classAOperations: 1 }]);
    expect(bucket.listCalls).toEqual([{ prefix: "assets/", cursor: undefined }]);
    expect(await handlers.listAssets(web, {})).toEqual([ENTRY_C, ENTRY_B, ENTRY_A]);
  });
});
