// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import type {
  ArticleStatus,
  DeleteArticleResult,
  PublishResult,
  UnpublishResult,
} from "@cms/api-contract/schemas";
import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import {
  alertText,
  createFakeClient,
  FAST_TIMINGS,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
  typeAtEnd,
} from "./editor-harness";
import { wait } from "./test-utils";

const SLOW_REMOTE = { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 };
const COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567";

type Responder = (body: Record<string, unknown>) => Promise<Response> | Response;

interface PublicationHarness {
  patch: Responder;
  getItem?: (id: string) => Promise<Response> | Response;
  publish?: Responder;
  unpublish?: Responder;
  deleteArticle?: Responder;
  publicationCheck?: (id: string) => Promise<Response> | Response;
  backlinks?: (id: string) => Promise<Response> | Response;
}

async function mountPublicationEditor(
  id: string,
  articleStatus: ArticleStatus,
  harness: PublicationHarness,
  callbacks: {
    onArticlePublished?: (result: PublishResult) => void;
    onArticleUnpublished?: (result: UnpublishResult) => void;
    onArticleDeleted?: (result: DeleteArticleResult) => void;
  } = {},
) {
  await clearUnsyncedChange(id);
  const fake = createFakeClient(
    harness.patch,
    undefined,
    harness.getItem,
    undefined,
    undefined,
    undefined,
    undefined,
    harness.publish,
    harness.unpublish,
    harness.deleteArticle,
    harness.publicationCheck,
    harness.backlinks,
  );
  const mounted = await mountEditor({
    articleId: id,
    articleType: "blog",
    remote: makeDoc({ id, status: articleStatus }),
    articleStatus,
    hasDraft: true,
    client: fake.client,
    syncTimings: SLOW_REMOTE,
    onArticlePublished: callbacks.onArticlePublished,
    onArticleUnpublished: callbacks.onArticleUnpublished,
    onArticleDeleted: callbacks.onArticleDeleted,
  });
  return { ...mounted, fake };
}

function buttonNamed(host: HTMLElement, name: string) {
  return [...host.querySelectorAll("button")].find((button) => button.textContent === name);
}

async function openDialog(host: HTMLElement, triggerLabel: string) {
  await act(async () => {
    buttonNamed(host, triggerLabel)?.click();
    await wait(80);
  });
  const dialog = host.querySelector<HTMLDialogElement>("dialog[open]");
  if (!dialog) {
    throw new Error(`dialog for ${triggerLabel} did not open`);
  }
  return dialog;
}

async function clickDialogButton(dialog: HTMLDialogElement, label: string) {
  await act(async () => {
    [...dialog.querySelectorAll("button")].find((button) => button.textContent === label)?.click();
    await wait(80);
  });
}

function dialogButton(dialog: HTMLDialogElement, label: string) {
  return [...dialog.querySelectorAll("button")].find((button) => button.textContent === label);
}

describe("publishing an article from the editor", () => {
  it("shows frontmatter violations and cannot publish", async () => {
    const id = "blog/publish-invalid.md";
    const { host, fake } = await mountPublicationEditor(id, "draft", {
      patch: async () => expect.unreachable("nothing to save"),
      publicationCheck: async () =>
        jsonOk({
          action: "publish",
          frontmatterIssues: [{ field: "category", message: "カテゴリが未指定です。" }],
          referenceIssues: [],
        }),
      publish: async () => expect.unreachable("publish must not be sent"),
    });

    const dialog = await openDialog(host, "公開");

    expect(dialog.textContent).toContain("公開できない理由");
    expect(dialog.textContent).toContain("カテゴリが未指定です。");
    expect(dialogButton(dialog, "公開する")?.disabled).toBe(true);
    expect(fake.publicationCheckCalls).toEqual([id]);
    expect(fake.publishCalls).toHaveLength(0);
  });

  it("publishes despite reference warnings after saving unsynced edits first", async () => {
    const id = "blog/publish-warnings.md";
    const published = {
      id,
      status: "published",
      publishedAt: "2026-12-10T00:00:00+09:00",
      commitSha: COMMIT_SHA,
    };
    const onArticlePublished = vi.fn();
    const { view, host, fake } = await mountPublicationEditor(
      id,
      "draft",
      {
        patch: async (input) =>
          jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
        publicationCheck: async () =>
          jsonOk({
            action: "publish",
            frontmatterIssues: [],
            referenceIssues: [
              {
                code: "reference.draft",
                target: "blog/other.md",
                message: "未公開の記事を参照しています。",
              },
            ],
          }),
        publish: async () => jsonOk(published),
      },
      { onArticlePublished },
    );

    await typeAtEnd(view, "追記");
    await act(() => wait(FAST_TIMINGS.localSaveDelayMs + 30));
    const dialog = await openDialog(host, "公開");

    expect(fake.patchCalls).toHaveLength(1);
    expect(dialog.textContent).toContain("参照の警告");
    expect(dialog.textContent).toContain("未公開の記事を参照しています。");
    expect(dialogButton(dialog, "公開する")?.disabled).toBe(false);

    await clickDialogButton(dialog, "公開する");

    expect(fake.publishCalls).toEqual([{ id, revision: "rev-2" }]);
    expect(onArticlePublished).toHaveBeenCalledWith(published);
    expect(dialog.textContent).toContain("main に反映しました");
    expect(dialog.textContent).toContain(COMMIT_SHA.slice(0, 7));
    expect(dialog.textContent).not.toContain(COMMIT_SHA);
  });

  it("tells the user to look again when another device changed the article", async () => {
    const id = "blog/publish-conflict.md";
    const onArticlePublished = vi.fn();
    const { host, fake } = await mountPublicationEditor(
      id,
      "draft",
      {
        patch: async () => expect.unreachable("nothing to save"),
        getItem: async () => jsonOk(makeDoc({ id, body: "別端末の内容\n", revision: "rev-9" })),
        publicationCheck: async () =>
          jsonOk({ action: "publish", frontmatterIssues: [], referenceIssues: [] }),
        publish: async () => jsonErr(409, "REVISION_CONFLICT", "moved"),
      },
      { onArticlePublished },
    );

    const dialog = await openDialog(host, "公開");
    await clickDialogButton(dialog, "公開する");

    expect(fake.publishCalls).toEqual([{ id, revision: "rev-1" }]);
    expect(onArticlePublished).not.toHaveBeenCalled();
    expect(alertText(dialog)).toContain("別の端末で更新されています");
    expect(alertText(dialog)).toContain("もう一度公開してください");
  });

  it("shows the issues when publishing is refused for invalid frontmatter", async () => {
    const id = "blog/publish-422.md";
    const { host } = await mountPublicationEditor(id, "draft", {
      patch: async () => expect.unreachable("nothing to save"),
      publicationCheck: async () =>
        jsonOk({ action: "publish", frontmatterIssues: [], referenceIssues: [] }),
      publish: async () =>
        jsonErr(422, "INVALID_FRONTMATTER", "invalid", {
          issues: [{ field: "slug", message: "スラッグが重複しています。" }],
        }),
    });

    const dialog = await openDialog(host, "公開");
    await clickDialogButton(dialog, "公開する");

    expect(dialog.textContent).toContain("公開できない理由");
    expect(dialog.textContent).toContain("スラッグが重複しています。");
  });

  it("does not publish when the unsynced edits cannot reach GitHub", async () => {
    const id = "blog/publish-save-fails.md";
    const { view, host, fake } = await mountPublicationEditor(id, "draft", {
      patch: async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"),
      publicationCheck: async () => expect.unreachable("check must not run before saving"),
      publish: async () => expect.unreachable("publish must not be sent"),
    });

    await typeAtEnd(view, "まだ要る");
    await act(() => wait(FAST_TIMINGS.localSaveDelayMs + 30));
    const dialog = await openDialog(host, "公開");

    expect(fake.publicationCheckCalls).toHaveLength(0);
    expect(fake.publishCalls).toHaveLength(0);
    expect(dialogButton(dialog, "公開する")?.disabled).toBe(true);
    expect(alertText(dialog)).toContain("公開を中止しました");
  });
});

describe("unpublishing an article from the editor", () => {
  it("offers unpublishing only for a published article", async () => {
    const harness: PublicationHarness = {
      patch: async () => expect.unreachable("nothing to save"),
    };

    const published = await mountPublicationEditor("blog/pub.md", "published", harness);
    expect(buttonNamed(published.host, "非公開にする")).toBeDefined();
    expect(buttonNamed(published.host, "更新を公開")).toBeDefined();

    const unpublished = await mountPublicationEditor("blog/unpub.md", "unpublished", harness);
    expect(buttonNamed(unpublished.host, "非公開にする")).toBeUndefined();
    expect(buttonNamed(unpublished.host, "削除")).toBeDefined();

    const draft = await mountPublicationEditor("blog/draft-only.md", "draft", harness);
    expect(buttonNamed(draft.host, "非公開にする")).toBeUndefined();
    expect(buttonNamed(draft.host, "削除")).toBeUndefined();
  });

  it("shows backlinks and unpublishes on confirm", async () => {
    const id = "blog/unpublish-flow.md";
    const referencing = makeDoc({
      id: "blog/referencing.md",
      slug: "referencing",
      title: "参照する記事",
    });
    const unpublished = { id, status: "unpublished", commitSha: COMMIT_SHA };
    const onArticleUnpublished = vi.fn();
    const { host, fake } = await mountPublicationEditor(
      id,
      "published",
      {
        patch: async () => expect.unreachable("nothing to save"),
        backlinks: async () => jsonOk([referencing]),
        unpublish: async () => jsonOk(unpublished),
      },
      { onArticleUnpublished },
    );

    const dialog = await openDialog(host, "非公開にする");

    expect(fake.backlinksCalls).toEqual([id]);
    expect(dialog.textContent).toContain("参照する記事");
    expect(dialog.textContent).toContain("blog/referencing.md");

    await clickDialogButton(dialog, "非公開にする");

    expect(fake.unpublishCalls).toEqual([{ id, revision: "rev-1" }]);
    expect(onArticleUnpublished).toHaveBeenCalledWith(unpublished);
    expect(dialog.textContent).toContain("非公開にしました");
    expect(dialog.textContent).toContain(COMMIT_SHA.slice(0, 7));
  });
});

describe("deleting an article from the editor", () => {
  it("shows backlinks and the restore note, then deletes on confirm", async () => {
    const id = "blog/delete-flow.md";
    const referencing = makeDoc({
      id: "blog/referencing.md",
      slug: "referencing",
      title: "参照する記事",
    });
    const deleted = { id, commitSha: COMMIT_SHA };
    const onArticleDeleted = vi.fn();
    const { host, fake } = await mountPublicationEditor(
      id,
      "published",
      {
        patch: async () => expect.unreachable("nothing to save"),
        backlinks: async () => jsonOk([referencing]),
        deleteArticle: async () => jsonOk(deleted),
      },
      { onArticleDeleted },
    );

    const dialog = await openDialog(host, "削除");

    expect(dialog.textContent).toContain("破棄・削除済み");
    expect(dialog.textContent).toContain("復元できる");
    expect(dialog.textContent).toContain("公開済みの画像は削除しない");
    expect(dialog.textContent).toContain("参照する記事");
    expect(dialog.querySelector("input")).toBeNull();

    await clickDialogButton(dialog, "削除する");

    expect(fake.deleteCalls).toEqual([{ id, revision: "rev-1" }]);
    expect(onArticleDeleted).toHaveBeenCalledWith(deleted);
    expect(dialog.textContent).toContain("削除しました");
  });
});
