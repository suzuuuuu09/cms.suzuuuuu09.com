// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import type {
  ArticleStatus,
  ArticleType,
  DeleteArticleResult,
  DeployStatusResult,
  PublishResult,
  UnpublishResult,
} from "@cms/api-contract/schemas";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { PublishArticleDialog } from "@/components/publish-article-dialog";
import { getDeployStatusSnapshot } from "@/lib/deploy-status-store";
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
  deployStatus?: (commitSha: string) => Promise<Response> | Response;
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
  options: { onMain?: boolean; articleType?: ArticleType } = {},
) {
  const onMain = options.onMain ?? articleStatus !== "draft";
  const articleType = options.articleType ?? "blog";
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
    harness.deployStatus,
  );
  const mounted = await mountEditor({
    articleId: id,
    articleType,
    remote: makeDoc({ id, type: articleType, status: articleStatus, onMain }),
    articleStatus,
    onMain,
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
          assetsToCopy: [],
          missingAssets: [],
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

  it("keeps the old publishDate unless the option is chosen", async () => {
    const id = "blog/publish-keep-date.md";
    const { host, fake } = await mountPublicationEditor(id, "unpublished", {
      patch: async () => expect.unreachable("nothing to save"),
      publicationCheck: async () =>
        jsonOk({
          action: "publish",
          keptPublishDate: "2026-01-02",
          frontmatterIssues: [],
          referenceIssues: [],
          assetsToCopy: [],
          missingAssets: [],
        }),
      publish: async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"),
    });

    const dialog = await openDialog(host, "公開");
    await clickDialogButton(dialog, "公開する");

    expect(fake.publishCalls).toEqual([{ id, revision: "rev-1" }]);
  });

  it("republishes with today's date when the option is chosen, even over an unreadable date", async () => {
    const id = "blog/publish-redate.md";
    let answer: (response: Response) => void = () => {};
    const pending = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const { host, fake } = await mountPublicationEditor(id, "unpublished", {
      patch: async () => expect.unreachable("nothing to save"),
      publicationCheck: async () =>
        jsonOk({
          action: "publish",
          keptPublishDate: "2026年1月2日",
          frontmatterIssues: [{ field: "publishDate", message: "日付の形式が違います。" }],
          referenceIssues: [],
          assetsToCopy: [],
          missingAssets: [],
        }),
      publish: () => pending,
    });

    const dialog = await openDialog(host, "公開");
    expect(dialog.textContent).toContain("選ばないと 2026年1月2日 のままです。");
    expect(dialogButton(dialog, "公開する")?.disabled).toBe(true);

    const option = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => option?.click());
    expect(dialog.textContent).not.toContain("公開できない理由");
    await clickDialogButton(dialog, "公開する");

    expect(fake.publishCalls).toEqual([{ id, revision: "rev-1", resetPublishDate: true }]);
    expect(option?.disabled).toBe(true);

    await act(async () => {
      answer(jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"));
      await wait(30);
    });
    expect(option?.disabled).toBe(false);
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
            assetsToCopy: [],
            missingAssets: [],
          }),
        publish: async () => jsonOk(published),
        deployStatus: async () => jsonOk({ status: "success", runUrl: null }),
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
    expect(fake.deployStatusCalls).toEqual([COMMIT_SHA]);
    expect(dialog.textContent).toContain("デプロイが成功しました");
    await waitForDeployEntry(id);
  });

  it("shows the issues when publishing is refused for invalid frontmatter", async () => {
    const id = "blog/publish-422.md";
    const { host } = await mountPublicationEditor(id, "draft", {
      patch: async () => expect.unreachable("nothing to save"),
      publicationCheck: async () =>
        jsonOk({
          action: "publish",
          frontmatterIssues: [],
          referenceIssues: [],
          assetsToCopy: [],
          missingAssets: [],
        }),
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

  it("cannot publish again after a revision conflict until the check is taken again", async () => {
    const id = "blog/publish-conflict-stale.md";
    const published = {
      id,
      status: "published",
      publishedAt: "2026-12-10T00:00:00+09:00",
      commitSha: COMMIT_SHA,
    };
    let attempts = 0;
    const onArticlePublished = vi.fn();
    const { host, fake } = await mountPublicationEditor(
      id,
      "draft",
      {
        patch: async () => expect.unreachable("nothing to save"),
        getItem: async () => jsonOk(makeDoc({ id, body: "別端末の内容\n", revision: "rev-9" })),
        publicationCheck: async () =>
          jsonOk({
            action: "publish",
            frontmatterIssues: [],
            referenceIssues: [],
            assetsToCopy: [],
            missingAssets: [],
          }),
        publish: async () => {
          attempts += 1;
          return attempts === 1 ? jsonErr(409, "REVISION_CONFLICT", "moved") : jsonOk(published);
        },
      },
      { onArticlePublished },
    );

    const dialog = await openDialog(host, "公開");
    await clickDialogButton(dialog, "公開する");

    expect(onArticlePublished).not.toHaveBeenCalled();
    expect(alertText(dialog)).toContain("別の端末で更新されています");
    expect(alertText(dialog)).toContain("もう一度公開してください");
    expect(dialogButton(dialog, "公開する")?.disabled).toBe(true);

    await clickDialogButton(dialog, "キャンセル");
    const reopened = await openDialog(host, "公開");

    expect(fake.publicationCheckCalls).toEqual([id, id]);
    expect(dialogButton(reopened, "公開する")?.disabled).toBe(false);

    await clickDialogButton(reopened, "公開する");

    expect(fake.publishCalls).toEqual([
      { id, revision: "rev-1" },
      { id, revision: "rev-9" },
    ]);
    expect(onArticlePublished).toHaveBeenCalledTimes(1);
    expect(reopened.textContent).toContain("main に反映しました");
  });

  it("shows the assets a publish will copy and still allows publishing", async () => {
    const id = "blog/publish-copies-assets.md";
    const { host } = await mountPublicationEditor(id, "draft", {
      patch: async () => expect.unreachable("nothing to save"),
      publicationCheck: async () =>
        jsonOk({
          action: "publish",
          frontmatterIssues: [],
          referenceIssues: [],
          assetsToCopy: ["assets/publish-copies-assets-1700000000000.webp"],
          missingAssets: [],
        }),
      publish: async () => expect.unreachable("publish must not be sent"),
    });

    const dialog = await openDialog(host, "公開");

    expect(dialog.textContent).toContain("コピーする画像");
    expect(dialog.textContent).toContain("assets/publish-copies-assets-1700000000000.webp");
    expect(dialogButton(dialog, "公開する")?.disabled).toBe(false);
  });

  it("shows missing assets and cannot publish", async () => {
    const id = "blog/publish-missing-assets.md";
    const { host, fake } = await mountPublicationEditor(id, "draft", {
      patch: async () => expect.unreachable("nothing to save"),
      publicationCheck: async () =>
        jsonOk({
          action: "publish",
          frontmatterIssues: [],
          referenceIssues: [],
          assetsToCopy: [],
          missingAssets: ["assets/publish-missing-assets-1700000000000.webp"],
        }),
      publish: async () => expect.unreachable("publish must not be sent"),
    });

    const dialog = await openDialog(host, "公開");

    expect(dialog.textContent).toContain("見つからない画像");
    expect(dialog.textContent).toContain("assets/publish-missing-assets-1700000000000.webp");
    expect(dialogButton(dialog, "公開する")?.disabled).toBe(true);
    expect(fake.publishCalls).toHaveLength(0);
  });
});

describe("confirm dialogs send the revision they were prepared against", () => {
  const readyCheck = {
    action: "publish" as const,
    frontmatterIssues: [],
    referenceIssues: [],
    assetsToCopy: [],
    missingAssets: [],
  };

  type PreparedAction = "publish" | "unpublish" | "delete";
  const meta: Record<
    PreparedAction,
    { triggerLabel: string; confirmLabel: string; staleMessage: string; status: ArticleStatus }
  > = {
    publish: {
      triggerLabel: "公開",
      confirmLabel: "公開する",
      staleMessage: "もう一度公開してください",
      status: "draft",
    },
    unpublish: {
      triggerLabel: "非公開にする",
      confirmLabel: "非公開にする",
      staleMessage: "もう一度非公開化してください",
      status: "published",
    },
    delete: {
      triggerLabel: "削除",
      confirmLabel: "削除する",
      staleMessage: "もう一度削除してください",
      status: "published",
    },
  };

  async function expectPreparedRevisionSent(action: PreparedAction, pollDuringPrepare: boolean) {
    const { triggerLabel, confirmLabel, staleMessage, status } = meta[action];
    const id = `blog/${action}-prepared-${pollDuringPrepare ? "during" : "after"}.md`;
    let resolvePrepare!: (res: Response) => void;
    const prepareGate = pollDuringPrepare
      ? new Promise<Response>((resolve) => {
          resolvePrepare = resolve;
        })
      : null;
    const prepareResponse = () => (action === "publish" ? jsonOk(readyCheck) : jsonOk([]));
    const onActed = vi.fn();
    const conflictOrSuccess = (input: Record<string, unknown>, success: unknown) =>
      input.revision === "rev-1" ? jsonErr(409, "REVISION_CONFLICT", "moved") : jsonOk(success);

    const { host, fake, rerender } = await mountPublicationEditor(
      id,
      status,
      {
        patch: async () => expect.unreachable("nothing to save"),
        getItem: async () =>
          jsonOk(
            makeDoc({
              id,
              body: "別端末の内容\n",
              revision: "rev-9",
              status,
              onMain: status !== "draft",
            }),
          ),
        publicationCheck: async () => prepareGate ?? prepareResponse(),
        backlinks: async () => prepareGate ?? prepareResponse(),
        publish: async (input) =>
          conflictOrSuccess(input, {
            id,
            status: "published",
            publishedAt: "2026-12-10T00:00:00+09:00",
            commitSha: COMMIT_SHA,
          }),
        unpublish: async (input) =>
          conflictOrSuccess(input, { id, status: "unpublished", commitSha: COMMIT_SHA }),
        deleteArticle: async (input) => conflictOrSuccess(input, { id, commitSha: COMMIT_SHA }),
      },
      { onArticlePublished: onActed, onArticleUnpublished: onActed, onArticleDeleted: onActed },
    );

    const pollInOtherDeviceUpdate = async () => {
      await rerender({
        articleId: id,
        articleType: "blog",
        remote: makeDoc({
          id,
          body: "別端末の内容\n",
          revision: "rev-9",
          status,
          onMain: status !== "draft",
        }),
        client: fake.client,
        syncTimings: SLOW_REMOTE,
        articleStatus: status,
        onMain: status !== "draft",
        hasDraft: true,
        onArticlePublished: onActed,
        onArticleUnpublished: onActed,
        onArticleDeleted: onActed,
      });
      await act(() => wait(30));
    };

    const dialog = await openDialog(host, triggerLabel);
    if (pollDuringPrepare) {
      await pollInOtherDeviceUpdate();
      resolvePrepare(prepareResponse());
      await act(() => wait(80));
    } else {
      await pollInOtherDeviceUpdate();
    }
    expect(dialogButton(dialog, confirmLabel)?.disabled).toBe(false);

    await clickDialogButton(dialog, confirmLabel);

    const calls =
      action === "publish"
        ? fake.publishCalls
        : action === "unpublish"
          ? fake.unpublishCalls
          : fake.deleteCalls;
    expect(calls).toEqual([{ id, revision: "rev-1" }]);
    expect(onActed).not.toHaveBeenCalled();
    expect(alertText(dialog)).toContain(staleMessage);
  }

  it.each([
    { action: "publish" as const, timing: "after preparation", pollDuringPrepare: false },
    { action: "publish" as const, timing: "during preparation", pollDuringPrepare: true },
    { action: "unpublish" as const, timing: "after preparation", pollDuringPrepare: false },
    { action: "unpublish" as const, timing: "during preparation", pollDuringPrepare: true },
    { action: "delete" as const, timing: "after preparation", pollDuringPrepare: false },
    { action: "delete" as const, timing: "during preparation", pollDuringPrepare: true },
  ])(
    "sends the prepared revision for $action when a poll lands $timing",
    async ({ action, pollDuringPrepare }) => {
      await expectPreparedRevisionSent(action, pollDuringPrepare);
    },
  );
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

  it("does not unpublish when the backlinks cannot be loaded", async () => {
    const id = "blog/unpublish-backlinks-fail.md";
    const { host, fake } = await mountPublicationEditor(id, "published", {
      patch: async () => expect.unreachable("nothing to save"),
      backlinks: async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"),
      unpublish: async () => expect.unreachable("unpublish must not be sent"),
    });

    const dialog = await openDialog(host, "非公開にする");

    expect(fake.backlinksCalls).toEqual([id]);
    expect(fake.unpublishCalls).toHaveLength(0);
    expect(dialogButton(dialog, "非公開にする")?.disabled).toBe(true);
    expect(alertText(dialog)).toContain("バックリンクを取得できませんでした");
  });

  it("shows an error when unpublishing is refused as not published", async () => {
    const id = "blog/unpublish-not-published.md";
    const onArticleUnpublished = vi.fn();
    const { host, fake } = await mountPublicationEditor(
      id,
      "published",
      {
        patch: async () => expect.unreachable("nothing to save"),
        backlinks: async () => jsonOk([]),
        unpublish: async () => jsonErr(409, "NOT_PUBLISHED", "not published"),
      },
      { onArticleUnpublished },
    );

    const dialog = await openDialog(host, "非公開にする");
    await clickDialogButton(dialog, "非公開にする");

    expect(fake.unpublishCalls).toEqual([{ id, revision: "rev-1" }]);
    expect(onArticleUnpublished).not.toHaveBeenCalled();
    expect(alertText(dialog)).toContain("公開済みではありません");
  });

  it("cannot unpublish again after a revision conflict until the backlinks are loaded again", async () => {
    const id = "blog/unpublish-conflict-stale.md";
    const referencing = makeDoc({
      id: "blog/referencing.md",
      slug: "referencing",
      title: "参照する記事",
    });
    const unpublished = { id, status: "unpublished", commitSha: COMMIT_SHA };
    let attempts = 0;
    const { host, fake } = await mountPublicationEditor(id, "published", {
      patch: async () => expect.unreachable("nothing to save"),
      getItem: async () => jsonOk(makeDoc({ id, body: "別端末の内容\n", revision: "rev-9" })),
      backlinks: async () => jsonOk([referencing]),
      unpublish: async () => {
        attempts += 1;
        return attempts === 1 ? jsonErr(409, "REVISION_CONFLICT", "moved") : jsonOk(unpublished);
      },
    });

    const dialog = await openDialog(host, "非公開にする");
    expect(dialog.textContent).toContain("参照する記事");

    await clickDialogButton(dialog, "非公開にする");

    expect(alertText(dialog)).toContain("もう一度非公開化してください");
    expect(dialogButton(dialog, "非公開にする")?.disabled).toBe(true);
    expect(dialog.textContent).not.toContain("参照する記事");

    await clickDialogButton(dialog, "キャンセル");
    const reopened = await openDialog(host, "非公開にする");

    expect(fake.backlinksCalls).toEqual([id, id]);
    expect(reopened.textContent).toContain("参照する記事");
    expect(dialogButton(reopened, "非公開にする")?.disabled).toBe(false);

    await clickDialogButton(reopened, "非公開にする");

    expect(fake.unpublishCalls).toEqual([
      { id, revision: "rev-1" },
      { id, revision: "rev-9" },
    ]);
    expect(reopened.textContent).toContain("非公開にしました");
  });

  it("saves unsynced edits first before loading backlinks for unpublishing", async () => {
    const id = "blog/unpublish-save-first.md";
    const unpublished = { id, status: "unpublished", commitSha: COMMIT_SHA };
    const { view, host, fake } = await mountPublicationEditor(id, "published", {
      patch: async (input) => jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
      backlinks: async () => jsonOk([]),
      unpublish: async () => jsonOk(unpublished),
    });

    await typeAtEnd(view, "追記");
    await act(() => wait(FAST_TIMINGS.localSaveDelayMs + 30));
    const dialog = await openDialog(host, "非公開にする");

    expect(fake.patchCalls).toHaveLength(1);
    expect(fake.backlinksCalls).toEqual([id]);
    await clickDialogButton(dialog, "非公開にする");
    expect(fake.unpublishCalls).toEqual([{ id, revision: "rev-2" }]);
  });

  it("aborts opening unpublish when saving unsynced edits fails", async () => {
    const id = "blog/unpublish-save-fails.md";
    const { view, host, fake } = await mountPublicationEditor(id, "published", {
      patch: async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"),
      backlinks: async () => expect.unreachable("backlinks must not load before save succeeds"),
      unpublish: async () => expect.unreachable("unpublish must not be sent"),
    });

    await typeAtEnd(view, "まだ要る");
    await act(() => wait(FAST_TIMINGS.localSaveDelayMs + 30));
    const dialog = await openDialog(host, "非公開にする");

    expect(fake.backlinksCalls).toHaveLength(0);
    expect(fake.unpublishCalls).toHaveLength(0);
    expect(dialogButton(dialog, "非公開にする")?.disabled).toBe(true);
    expect(alertText(dialog)).toContain("非公開化を中止しました");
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

  it("does not delete when the backlinks cannot be loaded", async () => {
    const id = "blog/delete-backlinks-fail.md";
    const { host, fake } = await mountPublicationEditor(id, "published", {
      patch: async () => expect.unreachable("nothing to save"),
      backlinks: async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"),
      deleteArticle: async () => expect.unreachable("delete must not be sent"),
    });

    const dialog = await openDialog(host, "削除");

    expect(fake.backlinksCalls).toEqual([id]);
    expect(fake.deleteCalls).toHaveLength(0);
    expect(dialogButton(dialog, "削除する")?.disabled).toBe(true);
    expect(alertText(dialog)).toContain("バックリンクを取得できませんでした");
  });

  it("does not delete when the unsynced edits cannot reach GitHub first", async () => {
    const id = "blog/delete-save-fails.md";
    const { view, host, fake } = await mountPublicationEditor(id, "published", {
      patch: async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"),
      backlinks: async () => expect.unreachable("backlinks must not load before saving"),
      deleteArticle: async () => expect.unreachable("delete must not be sent"),
    });

    await typeAtEnd(view, "まだ要る");
    await act(() => wait(FAST_TIMINGS.localSaveDelayMs + 30));
    const dialog = await openDialog(host, "削除");

    expect(fake.backlinksCalls).toHaveLength(0);
    expect(fake.deleteCalls).toHaveLength(0);
    expect(dialogButton(dialog, "削除する")?.disabled).toBe(true);
    expect(alertText(dialog)).toContain("削除を中止しました");
  });

  it("shows an error when deleting is refused as not on main", async () => {
    const id = "blog/delete-not-on-main.md";
    const onArticleDeleted = vi.fn();
    const { host, fake } = await mountPublicationEditor(
      id,
      "published",
      {
        patch: async () => expect.unreachable("nothing to save"),
        backlinks: async () => jsonOk([]),
        deleteArticle: async () => jsonErr(409, "NOT_ON_MAIN", "no main copy"),
      },
      { onArticleDeleted },
    );

    const dialog = await openDialog(host, "削除");
    await clickDialogButton(dialog, "削除する");

    expect(fake.deleteCalls).toEqual([{ id, revision: "rev-1" }]);
    expect(onArticleDeleted).not.toHaveBeenCalled();
    expect(alertText(dialog)).toContain("main にないため削除できません");
  });

  it("shows an error when deleting a missing article", async () => {
    const id = "blog/delete-not-found.md";
    const onArticleDeleted = vi.fn();
    const { host, fake } = await mountPublicationEditor(
      id,
      "published",
      {
        patch: async () => expect.unreachable("nothing to save"),
        backlinks: async () => jsonOk([]),
        deleteArticle: async () => jsonErr(404, "NOT_FOUND", "gone"),
      },
      { onArticleDeleted },
    );

    const dialog = await openDialog(host, "削除");
    await clickDialogButton(dialog, "削除する");

    expect(fake.deleteCalls).toEqual([{ id, revision: "rev-1" }]);
    expect(onArticleDeleted).not.toHaveBeenCalled();
    expect(alertText(dialog)).toContain("記事が見つかりませんでした");
  });

  it("cannot delete again after a revision conflict until the backlinks are loaded again", async () => {
    const id = "blog/delete-conflict-stale.md";
    const referencing = makeDoc({
      id: "blog/referencing.md",
      slug: "referencing",
      title: "参照する記事",
    });
    const deleted = { id, commitSha: COMMIT_SHA };
    let attempts = 0;
    const { host, fake } = await mountPublicationEditor(id, "published", {
      patch: async () => expect.unreachable("nothing to save"),
      getItem: async () => jsonOk(makeDoc({ id, body: "別端末の内容\n", revision: "rev-9" })),
      backlinks: async () => jsonOk([referencing]),
      deleteArticle: async () => {
        attempts += 1;
        return attempts === 1 ? jsonErr(409, "REVISION_CONFLICT", "moved") : jsonOk(deleted);
      },
    });

    const dialog = await openDialog(host, "削除");
    expect(dialog.textContent).toContain("参照する記事");

    await clickDialogButton(dialog, "削除する");

    expect(alertText(dialog)).toContain("もう一度削除してください");
    expect(dialogButton(dialog, "削除する")?.disabled).toBe(true);
    expect(dialog.textContent).not.toContain("参照する記事");

    await clickDialogButton(dialog, "キャンセル");
    const reopened = await openDialog(host, "削除");

    expect(fake.backlinksCalls).toEqual([id, id]);
    expect(reopened.textContent).toContain("参照する記事");
    expect(dialogButton(reopened, "削除する")?.disabled).toBe(false);

    await clickDialogButton(reopened, "削除する");

    expect(fake.deleteCalls).toEqual([
      { id, revision: "rev-1" },
      { id, revision: "rev-9" },
    ]);
    expect(reopened.textContent).toContain("削除しました");
  });

  it("offers deleting for an article on main before publishing and for a fixed page", async () => {
    const harness: PublicationHarness = {
      patch: async () => expect.unreachable("nothing to save"),
    };

    const beforePublish = await mountPublicationEditor(
      "blog/on-main-before-publish.md",
      "draft",
      harness,
      {},
      { onMain: true },
    );
    expect(buttonNamed(beforePublish.host, "削除")).toBeDefined();
    expect(buttonNamed(beforePublish.host, "非公開にする")).toBeUndefined();

    const page = await mountPublicationEditor(
      "about.md",
      "draft",
      harness,
      {},
      {
        onMain: true,
        articleType: "page",
      },
    );
    expect(buttonNamed(page.host, "削除")).toBeDefined();
    expect(buttonNamed(page.host, "非公開にする")).toBeUndefined();
  });
});

describe("deploy status polling in the publish dialog", () => {
  it("polls every ten seconds and links to the failed run, then stops", async () => {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const runUrl = "https://github.com/owner/repo/actions/runs/42";
    const loadDeployStatus = vi
      .fn()
      .mockResolvedValueOnce({ status: "pending", runUrl: null })
      .mockResolvedValue({ status: "failure", runUrl });

    try {
      await act(async () => {
        root.render(
          createElement(PublishArticleDialog, {
            published: false,
            disabled: false,
            onPrepare: async () => ({
              kind: "ready" as const,
              check: {
                action: "publish" as const,
                frontmatterIssues: [],
                referenceIssues: [],
                assetsToCopy: [],
                missingAssets: [],
              },
            }),
            onPublish: async () => ({ kind: "success" as const, commitSha: COMMIT_SHA }),
            onLoadDeployStatus: loadDeployStatus,
          }),
        );
      });

      await act(async () => {
        buttonNamed(host, "公開")?.click();
        await vi.advanceTimersByTimeAsync(0);
      });
      const dialog = host.querySelector<HTMLDialogElement>("dialog[open]");
      if (!dialog) {
        throw new Error("publish dialog did not open");
      }

      await act(async () => {
        dialogButton(dialog, "公開する")?.click();
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(dialog.textContent).toContain("main に反映しました");
      expect(dialog.textContent).toContain("デプロイの状態を確認中");
      expect(loadDeployStatus).toHaveBeenCalledTimes(1);
      expect(loadDeployStatus).toHaveBeenCalledWith(COMMIT_SHA);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(loadDeployStatus).toHaveBeenCalledTimes(2);
      expect(dialog.textContent).toContain("デプロイが失敗しました");
      const link = dialog.querySelector<HTMLAnchorElement>(`a[href="${runUrl}"]`);
      expect(link?.textContent).toContain("GitHub の実行を見る");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(loadDeployStatus).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.useRealTimers();
    }
  });

  type LoadDeployStatus = (commitSha: string) => Promise<DeployStatusResult>;

  async function setupPublishedDialog(loadDeployStatus: LoadDeployStatus) {
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        createElement(PublishArticleDialog, {
          published: false,
          disabled: false,
          onPrepare: async () => ({
            kind: "ready" as const,
            check: {
              action: "publish" as const,
              frontmatterIssues: [],
              referenceIssues: [],
              assetsToCopy: [],
              missingAssets: [],
            },
          }),
          onPublish: async () => ({ kind: "success" as const, commitSha: COMMIT_SHA }),
          onLoadDeployStatus: loadDeployStatus,
        }),
      );
    });
    await act(async () => {
      buttonNamed(host, "公開")?.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    const dialog = host.querySelector<HTMLDialogElement>("dialog[open]");
    if (!dialog) {
      throw new Error("publish dialog did not open");
    }
    await act(async () => {
      dialogButton(dialog, "公開する")?.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    return {
      dialog,
      teardown: async () => {
        await act(async () => {
          root.unmount();
        });
        host.remove();
        vi.useRealTimers();
      },
    };
  }

  it("keeps watching after a transient failure and shows the success that follows", async () => {
    const loadDeployStatus = vi
      .fn<LoadDeployStatus>()
      .mockRejectedValueOnce(new Error("一時的な失敗"))
      .mockResolvedValue({ status: "success", runUrl: null });
    const { dialog, teardown } = await setupPublishedDialog(loadDeployStatus);

    try {
      expect(loadDeployStatus).toHaveBeenCalledTimes(1);
      expect(dialog.textContent).toContain("デプロイの状態を確認中");
      expect(dialog.textContent).not.toContain("デプロイの状態は取得できませんでした");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(loadDeployStatus).toHaveBeenCalledTimes(2);
      expect(dialog.textContent).toContain("デプロイが成功しました");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(loadDeployStatus).toHaveBeenCalledTimes(2);
    } finally {
      await teardown();
    }
  });

  it("shows unknown and stops when pending runs past the attempt limit", async () => {
    const loadDeployStatus = vi
      .fn<LoadDeployStatus>()
      .mockResolvedValue({ status: "pending", runUrl: null });
    const { dialog, teardown } = await setupPublishedDialog(loadDeployStatus);

    try {
      expect(loadDeployStatus).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(600_000);
      });

      expect(loadDeployStatus).toHaveBeenCalledTimes(60);
      expect(dialog.textContent).toContain("デプロイの状態は取得できませんでした");
      expect(dialog.textContent).not.toContain("デプロイの状態を確認中");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(loadDeployStatus).toHaveBeenCalledTimes(60);
    } finally {
      await teardown();
    }
  });
});

describe("dialogs naming the open article (editor wiring)", () => {
  const readyCheck = {
    action: "publish" as const,
    frontmatterIssues: [],
    referenceIssues: [],
    assetsToCopy: [],
    missingAssets: [],
  };

  it("names the open article in the publish, unpublish, and delete dialogs", async () => {
    const publishedId = "blog/named-dialogs.md";
    const published = await mountPublicationEditor(publishedId, "published", {
      patch: async () => expect.unreachable("nothing to save"),
      publicationCheck: async () => jsonOk(readyCheck),
      backlinks: async () => jsonOk([]),
      unpublish: async () => expect.unreachable("not unpublishing"),
      deleteArticle: async () => expect.unreachable("not deleting"),
    });

    const publishDialog = await openDialog(published.host, "更新を公開");
    expect(publishDialog.textContent).toContain("Autosync Title");
    await clickDialogButton(publishDialog, "閉じる");

    const unpublishDialog = await openDialog(published.host, "非公開にする");
    expect(unpublishDialog.textContent).toContain("Autosync Title");
    await clickDialogButton(unpublishDialog, "閉じる");

    const deleteDialog = await openDialog(published.host, "削除");
    expect(deleteDialog.textContent).toContain("Autosync Title");
  });

  it("falls back to the article ID in the publish dialog when the article is untitled", async () => {
    const id = "blog/untitled-wired.md";
    await clearUnsyncedChange(id);
    const fake = createFakeClient(
      async () => expect.unreachable("nothing to save"),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async () => jsonOk(readyCheck),
    );
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id, title: "", frontmatterRaw: "slug: untitled-wired\n" }),
      client: fake.client,
      syncTimings: SLOW_REMOTE,
    });

    const dialog = await openDialog(host, "公開");
    expect(dialog.textContent).toContain(id);
    expect(dialog.textContent).not.toContain("Autosync Title");
  });
});

async function waitForDeployEntry(id: string) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const entry = getDeployStatusSnapshot().get(id);
    if (entry?.commitSha) {
      expect(entry.commitSha).toBe(COMMIT_SHA);
      expect(entry.status?.status).toBe("success");
      return;
    }
    await act(() => wait(20));
  }
  throw new Error(`no deploy status stored under article id ${id}`);
}
