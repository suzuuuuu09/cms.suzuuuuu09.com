import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal, UploadAssetInput } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { draftRefName } from "@/server/github/ref-names";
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
    assetUpload: { bucket, reserveR2Write: reserve.reserveR2Write },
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

    expect(result).toEqual({ key: `assets/draft-hello-${NOW}.webp`, created: true });
    expect(bucket.objects.has(result.key)).toBe(true);
    expect(bucket.objects.has(`assets/hello-${NOW}.webp`)).toBe(false);
  });

  it("names the asset key from the main slug when no draft exists", async () => {
    const { bucket, handlers } = setup({
      [ARTICLE_ID]: articleFile("hello", "Hello"),
    });

    const result = await handlers.uploadAsset(web, uploadInput());

    expect(result).toEqual({ key: `assets/hello-${NOW}.webp`, created: true });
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
