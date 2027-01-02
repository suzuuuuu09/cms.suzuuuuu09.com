// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { undo } from "@codemirror/commands";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { ArticleEditor } from "@/components/article-editor";
import { classifySyncError } from "@/lib/sync-polling";
import { clearUnsyncedChange, loadUnsyncedChange, recordEdit } from "@/lib/unsynced-changes";
import {
  alertText,
  cleanups,
  createEditorHost,
  createFakeClient,
  FAST_TIMINGS,
  holdArticleLock,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
  statusSaveButton,
  typeAtEnd,
} from "./editor-harness";
import { wait, waitFor } from "./test-utils";
describe("ArticleEditor autosync and protections", () => {
  it("flushes to IndexedDB within localSaveMaxWaitMs even during continuous typing", async () => {
    const id = "blog/maxwait-local.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );

    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        localSaveDelayMs: 60,
        localSaveMaxWaitMs: 55,
        remoteSaveDelayMs: 5_000,
      },
    });

    // Fake timers: the real gap between the typings is the wait plus act
    // flushing, and under parallel workers CPU contention inflated it past
    // localSaveMaxWaitMs, so the first flush saved only "1". Advancing the
    // clock keeps "2" inside the max-wait window (55ms) and stops at 60ms,
    // before the debounce from "2" (60ms after it) could fire instead.
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await typeAtEnd(view, "1");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      await typeAtEnd(view, "2");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });

      const saved = await loadUnsyncedChange(id);
      expect(saved?.body).toBe(`${remote.body}12`);
      expect(saved?.baseBody).toBe(remote.body);
      expect(saved?.baseFrontmatterRaw).toBe(remote.frontmatterRaw);
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-saves to GitHub after delay, clears IndexedDB, and notifies onRemoteSynced", async () => {
    const id = "blog/auto-remote.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const onRemoteSynced = vi.fn();
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );

    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
      onRemoteSynced,
    });

    await typeAtEnd(view, "追記");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 50));

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]).toMatchObject({
      id,
      revision: "rev-1",
      body: `${remote.body}追記`,
      frontmatterRaw: remote.frontmatterRaw,
    });
    expect(await loadUnsyncedChange(id)).toBeUndefined();
    expect(host.textContent).toMatch(/保存済み（\d{2}:\d{2}）/);
    expect(onRemoteSynced).toHaveBeenCalledWith(expect.objectContaining({ revision: "rev-2" }));
  });

  it("keeps saving serial when new edits arrive mid-flight and sends the follow-up edit afterwards", async () => {
    const id = "blog/serial-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });

    let resolveFirst!: (res: Response) => void;
    let callNum = 0;
    const { client, patchCalls } = createFakeClient((input) => {
      callNum += 1;
      if (callNum === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" }));
    });

    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(view, "A");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
    expect(patchCalls).toHaveLength(1);

    await typeAtEnd(view, "B");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
    expect(patchCalls).toHaveLength(1);

    await act(async () => {
      resolveFirst(jsonOk(makeDoc({ id, body: `${remote.body}A`, revision: "rev-2" })));
      await wait(10);
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 60));

    expect(patchCalls).toHaveLength(2);
    expect(patchCalls[1]).toMatchObject({
      id,
      revision: "rev-2",
      body: `${remote.body}AB`,
    });
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("keeps the status button quiet when synced, commits at once when pressed, and keeps Cmd/Ctrl+S local", async () => {
    const id = "blog/manual-save.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );

    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 10_000 },
    });

    expect(statusSaveButton(host)?.querySelector("svg")).toBeNull();
    expect(statusSaveButton(host)?.getAttribute("aria-label")).toBe("今すぐ保存（状態：保存済み）");
    expect(patchCalls).toHaveLength(0);

    await typeAtEnd(view, "手動");
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }),
      );
      await wait(30);
    });
    expect(patchCalls).toHaveLength(0);
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}手動`);

    const saveBtn = statusSaveButton(host);
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn?.click();
      await wait(30);
    });
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toBe(`${remote.body}手動`);
  });

  it("pauses remote auto-save while frontmatter is invalid and resumes once fixed", async () => {
    const id = "blog/invalid-fm.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );

    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    const yamlTab = [...host.querySelectorAll("button")].find((b) => b.textContent === "YAML");
    await act(async () => {
      yamlTab?.click();
    });

    const textarea = host.querySelector(
      'textarea[aria-label="Frontmatter（YAML）"]',
    ) as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "category: invalid-category\n");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 60));

    expect(patchCalls).toHaveLength(0);
    expect(alertText(host)).toContain("自動保存を一時停止");
    expect((await loadUnsyncedChange(id))?.frontmatterRaw).toBe("category: invalid-category\n");

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "title: Fixed\nslug: invalid-fm\ncategory: tech\n");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 60));

    expect(patchCalls).toHaveLength(1);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("does not send a changed slug of a published article, also after a body edit", async () => {
    const id = "blog/published-slug.md";
    await clearUnsyncedChange(id);
    const { client, patchCalls } = createFakeClient(() =>
      jsonErr(422, "INVALID_FRONTMATTER", "Frontmatter cannot be saved."),
    );
    const { host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      isPublishedOnMain: true,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await act(async () => {
      [...host.querySelectorAll("button")].find((b) => b.textContent === "YAML")?.click();
    });
    await act(async () => {
      const textarea = host.querySelector('textarea[aria-label="Frontmatter（YAML）"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "title: Autosync Title\nslug: moved\n");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await typeAtEnd(view, "追記");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 60));

    expect(patchCalls).toHaveLength(0);
    expect(alertText(host)).toContain("slug");
  });

  it("stops auto-save and keeps IndexedDB on 409 conflict and 401 auth expiration", async () => {
    const conflictId = "blog/conflict-409.md";
    await clearUnsyncedChange(conflictId);
    const conflictRemote = makeDoc({ id: conflictId });
    const { client: conflictClient, patchCalls: conflictCalls } = createFakeClient(
      () => jsonErr(409, "REVISION_CONFLICT", "Conflict"),
      undefined,
      () =>
        jsonOk(
          makeDoc({
            id: conflictId,
            body: "# 見出し\n\n別端末\n",
            revision: "rev-2",
          }),
        ),
    );

    const first = await mountEditor({
      articleId: conflictId,
      articleType: "blog",
      remote: conflictRemote,
      client: conflictClient,
      syncTimings: FAST_TIMINGS,
    });
    await typeAtEnd(first.view, "競合");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 80));

    expect(conflictCalls).toHaveLength(1);
    expect(first.host.querySelector('[aria-label="競合の解決"]')).not.toBeNull();
    expect((await loadUnsyncedChange(conflictId))?.body).toBe(`${conflictRemote.body}競合`);
    await first.close();

    const authId = "blog/auth-401.md";
    await clearUnsyncedChange(authId);
    const authRemote = makeDoc({ id: authId });
    const onAuthExpired = vi.fn();
    const { client: authClient, patchCalls: authCalls } = createFakeClient(() =>
      jsonErr(401, "UNAUTHORIZED", "Expired"),
    );

    const second = await mountEditor({
      articleId: authId,
      articleType: "blog",
      remote: authRemote,
      client: authClient,
      syncTimings: FAST_TIMINGS,
      onAuthExpired,
    });
    await typeAtEnd(second.view, "未送信");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 80));

    expect(authCalls).toHaveLength(1);
    expect(onAuthExpired).toHaveBeenCalledTimes(1);
    expect(alertText(second.host)).toContain("ログイン");
    expect((await loadUnsyncedChange(authId))?.body).toBe(`${authRemote.body}未送信`);
  });

  it("retries 503 with backoff and retries immediately when coming back online", async () => {
    const id = "blog/retry-503.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    let attempt = 0;
    const { client, patchCalls } = createFakeClient(async (input) => {
      attempt += 1;
      if (attempt === 1) {
        return jsonErr(503, "UPSTREAM_UNAVAILABLE", "GitHub down", { retryAfterSeconds: 60 });
      }
      return jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" }));
    });

    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(view, "障害中");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));

    expect(patchCalls).toHaveLength(1);
    expect(alertText(host)).toContain("再試行");

    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await wait(40);
    });
    expect(patchCalls).toHaveLength(2);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it.each([
    { label: "Retry-After", id: "blog/backoff-kept.md" },
    { label: "network-error", id: "blog/backoff-network.md" },
  ])(
    "does not overwrite a $label backoff with the periodic remote-save delay",
    async ({ id, label }) => {
      await clearUnsyncedChange(id);
      const remote = makeDoc({ id });
      let attempts = 0;
      const { client, patchCalls } = createFakeClient(async () => {
        attempts += 1;
        if (label === "network-error" && attempts === 1) {
          throw new Error("network down");
        }
        return jsonErr(503, "UPSTREAM_UNAVAILABLE", "GitHub down", { retryAfterSeconds: 60 });
      });

      const { view } = await mountEditor({
        articleId: id,
        articleType: "blog",
        remote,
        client,
        syncTimings: { ...FAST_TIMINGS, backoffInitialMs: 5_000, backoffMaxMs: 5_000 },
      });

      await typeAtEnd(view, "障害中");
      await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
      expect(patchCalls).toHaveLength(1);

      await act(() => wait(250));
      expect(patchCalls).toHaveLength(1);
    },
  );

  it("offers recreate and discard on 404 when unsynced changes exist", async () => {
    const id = "blog/missing-404.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}残したい文`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );

    const onArticleRecreated = vi.fn();
    const { client, postCalls, patchCalls } = createFakeClient(
      async (input) =>
        jsonOk(
          makeDoc({
            id,
            body: String(input.body),
            frontmatterRaw: String(input.frontmatterRaw),
            revision: "rev-new-2",
          }),
        ),
      async () => jsonOk(makeDoc({ id, body: "## 概要\n", revision: "rev-new-1" }), 201),
    );

    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      remoteMissing: true,
      client,
      syncTimings: FAST_TIMINGS,
      onArticleRecreated,
    });

    expect(alertText(host)).toContain("リモートで見つかりません");
    const recreateBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    const discardBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("未同期の変更を破棄"),
    );
    expect(recreateBtn).toBeDefined();
    expect(discardBtn).toBeDefined();

    await act(async () => {
      recreateBtn?.click();
      await wait(40);
    });

    expect(postCalls).toHaveLength(1);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toBe(`${remote.body}残したい文`);
    expect(onArticleRecreated).toHaveBeenCalledWith(
      expect.objectContaining({ id, revision: "rev-new-2" }),
    );
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("applies live remote updates without unmounting, defers during IME composition, and does not re-save", async () => {
    const id = "blog/live-remote.md";
    await clearUnsyncedChange(id);
    const initial = makeDoc({ id, body: "最初\n", revision: "rev-1" });
    const { client, patchCalls } = createFakeClient(async () =>
      jsonOk(makeDoc({ id, revision: "rev-99" })),
    );

    const mounted = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: initial,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await mounted.rerender({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id, body: "CLI更新\n", revision: "rev-2" }),
      client,
      syncTimings: FAST_TIMINGS,
    });
    expect(mounted.handle.getMarkdown()).toBe("CLI更新\n");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 50));
    expect(patchCalls).toHaveLength(0);
    expect(await loadUnsyncedChange(id)).toBeUndefined();

    Object.defineProperty(mounted.view, "composing", { configurable: true, get: () => true });
    await mounted.rerender({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id, body: "CLI再更新\n", revision: "rev-3" }),
      client,
      syncTimings: FAST_TIMINGS,
    });
    expect(mounted.handle.getMarkdown()).toBe("CLI更新\n");

    Object.defineProperty(mounted.view, "composing", { configurable: true, get: () => false });
    await waitFor(
      () => mounted.handle.getMarkdown() === "CLI再更新\n",
      "applying the deferred remote update",
    );
    expect(patchCalls).toHaveLength(0);
  });

  it("still saves typing that follows a remote update", async () => {
    const id = "blog/typing-after-remote.md";
    await clearUnsyncedChange(id);
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
    );
    const props = {
      articleId: id,
      articleType: "blog" as const,
      client,
      syncTimings: FAST_TIMINGS,
    };
    const mounted = await mountEditor({
      ...props,
      remote: makeDoc({ id, body: "最初\n", revision: "rev-1" }),
    });

    await mounted.rerender({
      ...props,
      remote: makeDoc({ id, body: "CLI更新\n", revision: "rev-2" }),
    });
    await typeAtEnd(mounted.view, "続き");
    await waitFor(() => patchCalls.length > 0, "saving the typing");

    expect(patchCalls).toEqual([
      expect.objectContaining({ body: "CLI更新\n続き", revision: "rev-2" }),
    ]);
  });

  it("warns when another tab holds the lock and clears the warning once released and synced", async () => {
    const id = "blog/multitab.md";
    await clearUnsyncedChange(id);
    const release = await holdArticleLock(id);
    cleanups.push(release);
    const remote = makeDoc({ id });
    const { client } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );

    const { host, handle } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    expect(alertText(host)).toContain("別タブ");

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await act(async () => {
      otherTab.postMessage({
        type: "synced",
        tabId: "other-tab",
        articleId: id,
        doc: makeDoc({ id, body: "他タブ保存\n", revision: "rev-2" }),
      });
      await wait(20);
    });
    expect(handle.getMarkdown()).toBe("他タブ保存\n");
    expect(await loadUnsyncedChange(id)).toBeUndefined();

    await act(async () => {
      release();
      await wait(40);
    });

    await waitFor(() => !alertText(host).includes("別タブ"), "lock banner to clear");
  });

  it("flushes remote save within remoteSaveMaxWaitMs during continuous typing", async () => {
    const id = "blog/remote-maxwait.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );

    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        remoteSaveDelayMs: 120,
        remoteSaveMaxWaitMs: 90,
      },
    });

    // Fake timers, as in the local max-wait test above: advance to 95ms,
    // past the 90ms max wait but before the debounce from "2" (at 175ms).
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await typeAtEnd(view, "1");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(55);
      });
      await typeAtEnd(view, "2");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40);
      });

      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]?.body).toBe(`${remote.body}12`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops retrying on 500 UPSTREAM_MISCONFIGURED and 426 INCOMPATIBLE_API_VERSION", async () => {
    for (const [status, code] of [
      [500, "UPSTREAM_MISCONFIGURED"],
      [426, "INCOMPATIBLE_API_VERSION"],
    ] as const) {
      const id = `blog/fatal-${status}.md`;
      await clearUnsyncedChange(id);
      const remote = makeDoc({ id });
      const onFatalSyncError = vi.fn();
      const { client, patchCalls } = createFakeClient(() => jsonErr(status, code, `${code} msg`));

      const mounted = await mountEditor({
        articleId: id,
        articleType: "blog",
        remote,
        client,
        syncTimings: FAST_TIMINGS,
        onFatalSyncError,
      });

      await typeAtEnd(mounted.view, "x");
      await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + FAST_TIMINGS.backoffInitialMs + 60));

      expect(patchCalls).toHaveLength(1);
      expect(onFatalSyncError).toHaveBeenCalledWith(
        code,
        code === "UPSTREAM_MISCONFIGURED"
          ? {
              message: "サーバーの設定に問題があります。",
              nextStep: "管理者にお知らせください。",
              code: "UPSTREAM_MISCONFIGURED",
            }
          : {
              message: "サーバーと画面のバージョンが合いません。",
              nextStep: "画面を再読み込みしても解決しない場合は、管理者にお知らせください。",
              code: "INCOMPATIBLE_API_VERSION",
            },
      );
      expect(alertText(mounted.host)).toContain(code);
      await mounted.close();
    }
  });

  it("auto-resolves unsynced state when a remote update matches local text, or pauses on divergence", async () => {
    const matchId = "blog/match-remote.md";
    await clearUnsyncedChange(matchId);
    const initial = makeDoc({ id: matchId, body: "元\n", revision: "rev-1" });
    const { client, patchCalls } = createFakeClient(() =>
      jsonOk(makeDoc({ id: matchId, revision: "rev-9" })),
    );

    const matched = await mountEditor({
      articleId: matchId,
      articleType: "blog",
      remote: initial,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000 },
    });
    await typeAtEnd(matched.view, "同じ");
    await act(() => wait(FAST_TIMINGS.localSaveDelayMs + 30));
    expect(await loadUnsyncedChange(matchId)).toBeDefined();

    await matched.rerender({
      articleId: matchId,
      articleType: "blog",
      remote: makeDoc({ id: matchId, body: "元\n同じ", revision: "rev-2" }),
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000 },
    });
    await act(() => wait(30));

    expect(await loadUnsyncedChange(matchId)).toBeUndefined();
    expect(matched.host.querySelector('[role="status"]')?.textContent ?? "").toMatch(/^保存済み/);
    await matched.close();

    const divergeId = "blog/diverge-remote.md";
    await clearUnsyncedChange(divergeId);
    const divergeInit = makeDoc({ id: divergeId, body: "元\n", revision: "rev-1" });
    const diverged = await mountEditor({
      articleId: divergeId,
      articleType: "blog",
      remote: divergeInit,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await typeAtEnd(diverged.view, "ローカル");

    await diverged.rerender({
      articleId: divergeId,
      articleType: "blog",
      remote: makeDoc({ id: divergeId, body: "別端末\n", revision: "rev-2" }),
      client,
      syncTimings: FAST_TIMINGS,
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 50));

    expect(patchCalls).toHaveLength(0);
    expect(alertText(diverged.host)).toContain("リモートが更新されています");
  });

  it("shows only deletion notice on 404 without unsynced changes, and clears IndexedDB on discard", async () => {
    const cleanId = "blog/clean-404.md";
    await clearUnsyncedChange(cleanId);
    const { client } = createFakeClient(() => jsonErr(404, "NOT_FOUND", "Missing"));

    const clean = await mountEditor({
      articleId: cleanId,
      articleType: "blog",
      remote: makeDoc({ id: cleanId }),
      remoteMissing: true,
      client,
      syncTimings: FAST_TIMINGS,
    });
    expect(alertText(clean.host)).toContain("削除または移動されました");
    expect(
      [...clean.host.querySelectorAll("button")].some((b) => b.textContent?.includes("再作成")),
    ).toBe(false);
    await clean.close();

    const dirtyId = "blog/discard-404.md";
    await clearUnsyncedChange(dirtyId);
    const dirtyRemote = makeDoc({ id: dirtyId });
    await recordEdit(
      dirtyId,
      { body: `${dirtyRemote.body}破棄対象`, frontmatterRaw: dirtyRemote.frontmatterRaw },
      dirtyRemote,
      dirtyRemote.revision,
    );

    const dirty = await mountEditor({
      articleId: dirtyId,
      articleType: "blog",
      remote: dirtyRemote,
      remoteMissing: true,
      client,
      syncTimings: FAST_TIMINGS,
    });
    Object.assign(window, { confirm: vi.fn(() => true) });
    const discardBtn = [...dirty.host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("未同期の変更を破棄"),
    );
    await act(async () => {
      discardBtn?.click();
      await wait(30);
    });

    expect(await loadUnsyncedChange(dirtyId)).toBeUndefined();
    expect(dirty.handle.getMarkdown()).toBe(dirtyRemote.body);
    expect(dirty.host.textContent).toContain("リモートに記事なし");
    expect(dirty.host.querySelector('[role="status"]')?.textContent ?? "").not.toMatch(/^保存済み/);
    expect(dirty.host.querySelector('a[href="/edit"]')).not.toBeNull();
    expect(alertText(dirty.host)).toContain("削除または移動されました");
  });

  it("detects another tab opening the same article, preserves IndexedDB while other tab holds the lock, and clears stale badge on matched resume", async () => {
    const id = "blog/tab-open-and-idb.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}他タブの保存`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const release = await holdArticleLock(id);
    cleanups.push(release);

    const { client } = createFakeClient(async () => jsonOk(remote));
    const tabB = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000 },
    });

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await act(async () => {
      otherTab.postMessage({ type: "opened", tabId: "tab-idle", articleId: id });
      await wait(20);
    });
    const statusText = tabB.host.querySelector('[role="status"]')?.textContent ?? "";
    expect(statusText).toMatch(/^保存済み/);
    expect(alertText(tabB.host)).toContain("このタブでは編集できません");
    expect(tabB.view.state.readOnly).toBe(true);

    await typeAtEnd(tabB.view, "上書きしてはいけない文");
    await act(() => wait(FAST_TIMINGS.localSaveMaxWaitMs + 40));
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}他タブの保存`);
    await tabB.close();
    release();

    const matchId = "blog/resume-clear-badge.md";
    const matchRemote = makeDoc({ id: matchId, revision: "rev-2" });
    await recordEdit(
      matchId,
      { body: matchRemote.body, frontmatterRaw: matchRemote.frontmatterRaw },
      { ...matchRemote, body: "送信前の本文\n", revision: "rev-1" },
      "rev-1",
    );
    expect(await loadUnsyncedChange(matchId)).toBeDefined();
    const onUnsyncedChange = vi.fn();
    await mountEditor({
      articleId: matchId,
      articleType: "blog",
      remote: matchRemote,
      onUnsyncedChange,
    });
    expect(onUnsyncedChange).toHaveBeenCalledWith(matchId, false);
    expect(await loadUnsyncedChange(matchId)).toBeUndefined();
  });

  it("stops GitHub auto-save while keeping IndexedDB when syncPausedReason is auth", async () => {
    const id = "blog/paused-auth.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async () => jsonOk(remote));

    const { view, host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncPausedReason: "auth",
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(view, "保持される編集");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 50));

    expect(patchCalls).toHaveLength(0);
    expect(alertText(host)).toContain("再ログイン");
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}保持される編集`);
  });

  it("accepts no input while another tab holds the lock, and edits again once it lets go", async () => {
    const id = "blog/other-tab-released.md";
    await clearUnsyncedChange(id);
    const release = await holdArticleLock(id);
    cleanups.push(release);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const { view, handle } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });
    expect(view.state.readOnly).toBe(true);

    await typeAtEnd(view, "自タブ");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
    expect(handle.getMarkdown()).toBe(remote.body);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
    expect(patchCalls).toHaveLength(0);

    await act(async () => {
      release();
      await wait(40);
    });
    await waitFor(() => !view.state.readOnly, "lock to lift");

    await typeAtEnd(view, "解錠後");
    await waitFor(() => patchCalls.length >= 1, "save after lock release");
    let remaining: string | undefined = "pending";
    await waitFor(() => remaining === undefined, "unsynced record cleared after save", {
      tick: async () => {
        remaining = (await loadUnsyncedChange(id))?.body;
        await act(() => wait(10));
      },
    });
    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}解錠後`);
  });

  it("allows only one tab to edit when two open simultaneously, and the waiting tab leaves IndexedDB untouched", async () => {
    const id = "blog/two-tabs-simultaneous.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const syncTimings = { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 };

    const tabA = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings,
    });
    const tabB = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings,
    });

    expect(tabA.view.state.readOnly).toBe(false);
    expect(tabB.view.state.readOnly).toBe(true);
    expect(alertText(tabB.host)).toContain("このタブでは編集できません");

    await typeAtEnd(tabA.view, "先行タブ");
    let flushedBody: string | undefined;
    await waitFor(() => flushedBody === `${remote.body}先行タブ`, "tabA edit to flush", {
      tick: async () => {
        flushedBody = (await loadUnsyncedChange(id))?.body;
        await act(() => wait(10));
      },
    });

    await typeAtEnd(tabB.view, "待機タブの入力");
    await act(() => wait(FAST_TIMINGS.localSaveMaxWaitMs + 40));
    expect(tabB.handle.getMarkdown()).toBe(remote.body);
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}先行タブ`);
    expect(patchCalls).toHaveLength(0);
  });

  it("acquires the lock once the browser releases a crashed tab's lock", async () => {
    const id = "blog/other-tab-crashed.md";
    await clearUnsyncedChange(id);
    const release = await holdArticleLock(id);
    cleanups.push(release);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const { view, host, handle } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(view, "取り残さない");
    expect(alertText(host)).toContain("別タブ");
    expect(handle.getMarkdown()).toBe(remote.body);

    await act(async () => {
      release();
      await wait(40);
    });
    await waitFor(() => !view.state.readOnly, "lock to transfer after crash");

    expect(alertText(host)).not.toContain("別タブ");
    await typeAtEnd(view, "再入力");
    await waitFor(() => patchCalls.length >= 1, "save after crash recovery");
    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}再入力`);
  });

  it("does not let undo revert a change that arrived from another device", async () => {
    const id = "blog/undo-remote.md";
    await clearUnsyncedChange(id);
    const { client } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
    );
    const props = {
      articleId: id,
      articleType: "blog" as const,
      client,
      syncTimings: FAST_TIMINGS,
    };
    const editor = await mountEditor({ ...props, remote: makeDoc({ id, body: "元\n" }) });

    await editor.rerender({
      ...props,
      remote: makeDoc({ id, body: "別端末\n", revision: "rev-2" }),
    });
    await act(() => wait(20));
    await act(async () => {
      undo(editor.view);
    });

    expect(editor.handle.getMarkdown()).toBe("別端末\n");
  });

  it("resumes auto-save after an outage even when an edit returned to the remote text", async () => {
    const id = "blog/unavailable-then-revert.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    let calls = 0;
    const { client, patchCalls } = createFakeClient(async (input) => {
      calls += 1;
      return calls === 1
        ? jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down", { retryAfterSeconds: 60 })
        : jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" }));
    });
    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await typeAtEnd(view, "あ");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
    expect(patchCalls).toHaveLength(1);

    await act(async () => {
      const end = view.state.doc.length;
      view.dispatch({ changes: { from: end - 1, to: end, insert: "" } });
    });
    await typeAtEnd(view, "い");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));

    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}い`);
  });

  it.each([
    ["an HTTP 503 response", "http-503"],
    ["a network error", "network-error"],
  ] as const)(
    "keeps the edits under the recreated article when the follow-up patch fails with %s",
    async (_label, failure) => {
      const id = `blog/recreate-${failure}.md`;
      await clearUnsyncedChange(id);
      const remote = makeDoc({ id });
      await recordEdit(
        id,
        { body: `${remote.body}失いたくない`, frontmatterRaw: remote.frontmatterRaw },
        remote,
        remote.revision,
      );
      const recreatedId = `blog/recreate-${failure}-2.md`;
      const onArticleRecreated = vi.fn();
      const onUnsyncedChange = vi.fn();
      const { client } = createFakeClient(
        async () => {
          if (failure === "network-error") {
            throw new Error("network down");
          }
          return jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down");
        },
        async () =>
          jsonOk(makeDoc({ id: recreatedId, body: "## 概要\n", revision: "rev-new-1" }), 201),
      );
      const { host } = await mountEditor({
        articleId: id,
        articleType: "blog",
        remote,
        remoteMissing: true,
        client,
        syncTimings: FAST_TIMINGS,
        onArticleRecreated,
        onUnsyncedChange,
      });

      const recreateBtn = [...host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("新しい記事として再作成"),
      );
      await act(async () => {
        recreateBtn?.click();
        await wait(40);
      });

      expect(host.textContent).not.toContain("通信できませんでした");
      expect(onArticleRecreated).toHaveBeenCalledWith(expect.objectContaining({ id: recreatedId }));
      expect((await loadUnsyncedChange(recreatedId))?.body).toBe(`${remote.body}失いたくない`);
      expect(await loadUnsyncedChange(id)).toBeUndefined();
      expect(onUnsyncedChange.mock.calls).toContainEqual([recreatedId, true]);
      expect(onUnsyncedChange.mock.calls).toContainEqual([id, false]);
      expect(host.textContent).toContain("端末に保存済み・サーバー待ち");
    },
  );

  it("asks before discarding unsynced edits of an article missing on the remote", async () => {
    const id = "blog/discard-confirm.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}まだ要る`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const confirm = vi.fn(() => false);
    Object.assign(window, { confirm });
    const { client } = createFakeClient(async () => jsonErr(404, "NOT_FOUND", "Missing"));
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      remoteMissing: true,
      client,
    });

    const discardBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("未同期の変更を破棄"),
    );
    await act(async () => {
      discardBtn?.click();
      await wait(20);
    });

    expect(confirm).toHaveBeenCalled();
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}まだ要る`);
  });

  it("stays unsynced and auto-retries when saving into a recreated article under the same id fails", async () => {
    const id = "blog/recreate-same-id-retry.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}同じIDで再送`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const onArticleRecreated = vi.fn();
    const onUnsyncedChange = vi.fn();
    let patchAttempts = 0;
    const { client, patchCalls } = createFakeClient(
      async (input) => {
        patchAttempts += 1;
        if (patchAttempts === 1) {
          return jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down");
        }
        return jsonOk(
          makeDoc({
            id,
            body: String(input.body),
            frontmatterRaw: String(input.frontmatterRaw),
            revision: "rev-new-2",
          }),
        );
      },
      async () => jsonOk(makeDoc({ id, body: "## 概要\n", revision: "rev-new-1" }), 201),
    );
    const { host, rerender } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      remoteMissing: true,
      client,
      syncTimings: FAST_TIMINGS,
      onArticleRecreated,
      onUnsyncedChange,
    });

    const recreateBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    await act(async () => {
      recreateBtn?.click();
      await wait(40);
    });

    expect(onArticleRecreated).toHaveBeenCalled();
    expect(patchCalls).toHaveLength(1);
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}同じIDで再送`);
    expect(host.textContent).toContain("端末に保存済み・サーバー待ち");
    expect(onUnsyncedChange.mock.calls.at(-1)).toEqual([id, true]);

    await rerender({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id, body: "## 概要\n", revision: "rev-new-1" }),
      remoteMissing: false,
      client,
      syncTimings: FAST_TIMINGS,
      onArticleRecreated,
      onUnsyncedChange,
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 160));
    expect(patchCalls.length).toBeGreaterThanOrEqual(2);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("does not start auto-save when a missing article merely reappears through polling", async () => {
    const id = "blog/reappears-by-polling.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}復帰しても勝手に出し直さない`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const mounted = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      remoteMissing: true,
      client,
      syncTimings: FAST_TIMINGS,
    });

    await mounted.rerender({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      remoteMissing: false,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 120));

    expect(patchCalls).toHaveLength(0);
  });

  it("keeps the article when another tab with a higher id claims it after both typed", async () => {
    const id = "blog/mutual-lock.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const { view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });
    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await typeAtEnd(view, "先に入力");
    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "\uffff-other", articleId: id });
      await wait(FAST_TIMINGS.remoteSaveDelayMs + 40);
    });

    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}先に入力`);
  });

  const stubTabId = (tabId: string) => {
    const original = globalThis.crypto.randomUUID;
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      configurable: true,
      value: () => tabId,
    });
    return () => {
      Object.defineProperty(globalThis.crypto, "randomUUID", {
        configurable: true,
        value: original,
      });
    };
  };

  const mountAsTab = async (tabId: string, props: Parameters<typeof mountEditor>[0]) => {
    const restoreTabId = stubTabId(tabId);
    try {
      return await mountEditor(props);
    } finally {
      restoreTabId();
    }
  };

  it.each([
    { restoringTabId: "tab-a-restoring", label: "smaller" },
    { restoringTabId: "tab-z-restoring", label: "larger" },
  ])(
    "keeps the editing tab editable when another tab with a $label id opens the same article",
    async ({ restoringTabId }) => {
      const id = `blog/restore-tab-lock-${restoringTabId}.md`;
      await clearUnsyncedChange(id);
      const remote = makeDoc({ id });
      const { client, patchCalls } = createFakeClient(async (input) =>
        jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
      );
      const syncTimings = { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 };

      const editingTab = await mountAsTab("tab-m-editing", {
        articleId: id,
        articleType: "blog",
        remote,
        client,
        syncTimings,
      });
      await typeAtEnd(editingTab.view, "編集中タブの入力");
      let flushedBody: string | undefined;
      await waitFor(() => flushedBody === `${remote.body}編集中タブの入力`, "editing tab flush", {
        tick: async () => {
          flushedBody = (await loadUnsyncedChange(id))?.body;
          await act(() => wait(10));
        },
      });

      const restoringTab = await mountAsTab(restoringTabId, {
        articleId: id,
        articleType: "blog",
        remote,
        client,
        syncTimings,
      });
      expect(editingTab.view.state.readOnly).toBe(false);
      expect(restoringTab.view.state.readOnly).toBe(true);
      expect(restoringTab.handle.getMarkdown()).toBe(remote.body);
      expect(alertText(restoringTab.host)).toContain("このタブでは編集できません");
      expect(alertText(editingTab.host)).not.toContain("このタブでは編集できません");
      expect(patchCalls).toHaveLength(0);

      await editingTab.close();
      await waitFor(() => !restoringTab.view.state.readOnly, "restoring tab to acquire lock");
      expect(restoringTab.handle.getMarkdown()).toBe(`${remote.body}編集中タブの入力`);
    },
  );

  it("releases the first article lock and acquires the second when switching articles", async () => {
    const firstId = "blog/switch-from.md";
    const secondId = "blog/switch-to.md";
    await clearUnsyncedChange(firstId);
    await clearUnsyncedChange(secondId);
    const firstRemote = makeDoc({ id: firstId });
    const secondRemote = makeDoc({ id: secondId });
    const secondBody = `${secondRemote.body}復元された入力`;
    await recordEdit(
      secondId,
      { body: secondBody, frontmatterRaw: secondRemote.frontmatterRaw },
      secondRemote,
      secondRemote.revision,
    );
    const { client } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ body: String(input.body), revision: "rev-2" })),
    );
    const syncTimings = { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 };
    const mounted = await mountEditor({
      articleId: firstId,
      articleType: "blog",
      remote: firstRemote,
      client,
      syncTimings,
    });
    await typeAtEnd(mounted.view, "記事1での入力");
    let firstFlushed: string | undefined;
    await waitFor(
      () => firstFlushed === `${firstRemote.body}記事1での入力`,
      "first article edit to flush",
      {
        tick: async () => {
          firstFlushed = (await loadUnsyncedChange(firstId))?.body;
          await act(() => wait(10));
        },
      },
    );

    await mounted.rerender({
      articleId: secondId,
      articleType: "blog",
      remote: secondRemote,
      client,
      syncTimings,
    });
    await waitFor(
      () => mounted.host.textContent?.includes("復元された入力") ?? false,
      "second article to restore",
    );

    const releaseFirst = await holdArticleLock(firstId);
    releaseFirst();
  });
});

describe("classifySyncError", () => {
  it("stops syncing on 403 instead of retrying, as access will not come back by itself", () => {
    expect(classifySyncError({ status: 403, code: "FORBIDDEN" })).toEqual({ kind: "auth" });
  });
});

describe("PAYLOAD_TOO_LARGE in ArticleEditor", () => {
  it("shows the article-too-large message without opening frontmatter or showing the frontmatter button", async () => {
    const id = "blog/too-large.md";
    await clearUnsyncedChange(id);
    const { client } = createFakeClient(() =>
      jsonErr(422, "PAYLOAD_TOO_LARGE", "Article size exceeds the 500 KB limit."),
    );
    const { host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id }),
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 60_000, remoteSaveMaxWaitMs: 60_000 },
    });

    await typeAtEnd(view, "追記");
    await waitFor(() => statusSaveButton(host) !== undefined, "manual save button");
    await act(async () => {
      statusSaveButton(host)!.click();
    });
    await waitFor(
      () => alertText(host).includes("記事が大きすぎるため自動保存を一時停止しています。"),
      "payload too large alert",
    );

    const alert = alertText(host);
    expect(alert).toContain("記事が大きすぎるため自動保存を一時停止しています。");
    expect(alert).not.toContain("Frontmatter に不備がある");
    expect(alert).not.toContain("記事情報で修正");
    expect(host.querySelector('textarea[aria-label="Frontmatter（YAML）"]')).toBeNull();
  });
});

describe("review regressions and guards", () => {
  it("lifts invalid-frontmatter block and resumes autosave after fixing FM on a record with sending", async () => {
    const id = "blog/resumed-sending-invalid-fm.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: "本文\n", frontmatterRaw: "title: 元\nslug: a\n" });
    await recordEdit(
      id,
      { body: "本文\n途中", frontmatterRaw: "title: [\n" },
      remote,
      "rev-1",
      { body: remote.body, frontmatterRaw: remote.frontmatterRaw },
      { body: "本文\n送信済み", frontmatterRaw: remote.frontmatterRaw, revision: "rev-1" },
    );
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    );
    const { host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 60, remoteSaveMaxWaitMs: 120 },
    });

    await waitFor(
      () => alertText(host).includes("Frontmatter に不備があるため自動保存を一時停止"),
      "invalid-frontmatter block shown on resume",
    );

    await act(async () => {
      const infoButton = [...host.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("記事情報で修正"),
      );
      infoButton?.click();
      await wait(10);
    });
    const yamlBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "YAML");
    await act(async () => yamlBtn?.click());
    const yaml = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Frontmatter（YAML）"]',
    );
    expect(yaml).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        yaml,
        "title: 修正後\nslug: a\n",
      );
      yaml!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await typeAtEnd(view, "続き");

    await waitFor(() => patchCalls.length >= 1, "autosave resumed after fixing frontmatter");
    expect(alertText(host)).not.toContain("Frontmatter に不備がある");
  });

  it("retries with backoff and keeps typing when fetchRemote after 409 fails, then merges cleanly", async () => {
    const id = "blog/conflict-refetch-fail.md";
    await clearUnsyncedChange(id);
    let serverDoc = makeDoc({ id, body: "最初\n", revision: "rev-1" });
    let getCount = 0;
    const getSignals: Array<AbortSignal | null | undefined> = [];
    const { client, patchCalls } = createFakeClient(
      async (input) => {
        if (input.revision !== serverDoc.revision) {
          return jsonErr(409, "REVISION_CONFLICT", "conflict");
        }
        serverDoc = makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-3",
        });
        return jsonOk(serverDoc);
      },
      undefined,
      async (_id, init) => {
        getCount += 1;
        getSignals.push(init?.signal);
        if (getCount === 1) {
          return jsonErr(503, "UPSTREAM_UNAVAILABLE", "fetch failed");
        }
        return jsonOk(serverDoc);
      },
    );
    const { host, view, handle } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: serverDoc,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        remoteSaveDelayMs: 50,
        remoteSaveMaxWaitMs: 120,
        backoffInitialMs: 60,
        backoffMaxMs: 120,
      },
    });

    // Another device advances the server before our save lands.
    serverDoc = makeDoc({ id, body: "別端末\n最初\n", revision: "rev-2" });
    await typeAtEnd(view, "自分1");
    await waitFor(() => getCount >= 1, "first refetch after 409");
    expect(getSignals[0]).toBeInstanceOf(AbortSignal);
    expect(alertText(host)).toContain("サーバーに一時的に接続できません");
    expect(alertText(host)).not.toContain("最新の内容を取得でき次第");

    await typeAtEnd(view, "自分2");
    await waitFor(
      () => serverDoc.body === "別端末\n最初\n自分1自分2",
      "backoff retried 409+GET and merged both edits",
    );
    expect(getCount).toBeGreaterThanOrEqual(2);
    expect(patchCalls.length).toBeGreaterThanOrEqual(3);
    expect(handle.getMarkdown()).toBe("別端末\n最初\n自分1自分2");
  });

  it("ignores a remote prop update while a PATCH is in flight", async () => {
    const id = "blog/ignore-remote-inflight.md";
    await clearUnsyncedChange(id);
    const initial = makeDoc({ id, body: "初期\n", revision: "rev-1" });
    let answerPatch!: (res: Response) => void;
    const { client, patchCalls } = createFakeClient(
      () =>
        new Promise<Response>((resolve) => {
          answerPatch = resolve;
        }),
    );
    const { host, container, slots } = createEditorHost();
    const root = createRoot(container);
    const editorHandleRef = {
      current: null as import("@atomic-editor/editor").AtomicCodeMirrorEditorHandle | null,
    };
    const render = (remoteDoc: typeof initial) =>
      root.render(
        createElement(ArticleEditor, {
          articleId: id,
          articleType: "blog",
          remote: remoteDoc,
          client,
          syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 60_000, remoteSaveMaxWaitMs: 60_000 },
          editorHandleRef,
          statusSlot: slots.statusSlot,
          menuSlot: slots.menuSlot,
        }),
      );
    act(() => render(initial));
    cleanups.push(async () => {
      await act(async () => root.unmount());
      host.remove();
    });
    await waitFor(() => editorHandleRef.current !== null, "editor mounted");

    const { EditorView } = await import("@codemirror/view");
    const view = EditorView.findFromDOM(host.querySelector(".cm-content") as HTMLElement)!;
    await typeAtEnd(view, "編集中");
    await waitFor(() => statusSaveButton(slots.statusSlot) !== undefined, "save button");
    await act(async () => statusSaveButton(slots.statusSlot)!.click());
    await waitFor(() => patchCalls.length === 1, "PATCH in flight");

    // Remote prop advances to rev-2 on a different line while PATCH is still in flight.
    await act(async () => {
      render(makeDoc({ id, body: "別端末rev2\n初期\n", revision: "rev-2" }));
      await wait(40);
    });
    expect(editorHandleRef.current!.getMarkdown()).toBe("初期\n編集中");
    expect(host.querySelector('[aria-label="競合の解決"]')).toBeNull();

    await act(async () => {
      answerPatch(jsonOk(makeDoc({ id, body: "初期\n編集中", revision: "rev-2" })));
      await wait(20);
    });
  });

  it("clears device record and synced status when an undone edit fails with 503", async () => {
    const id = "blog/undo-then-503.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: "元の本文\n", revision: "rev-1" });
    let answerPatch!: (res: Response) => void;
    const { client, patchCalls } = createFakeClient(
      () =>
        new Promise<Response>((resolve) => {
          answerPatch = resolve;
        }),
    );
    const { host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: {
        ...FAST_TIMINGS,
        remoteSaveDelayMs: 60_000,
        remoteSaveMaxWaitMs: 60_000,
        backoffInitialMs: 60_000,
        backoffMaxMs: 60_000,
      },
    });

    await typeAtEnd(view, "取り消す");
    await waitFor(() => statusSaveButton(host) !== undefined, "save button");
    await act(async () => statusSaveButton(host)!.click());
    await waitFor(() => patchCalls.length === 1, "PATCH started");

    await act(async () => {
      undo(view);
      await wait(10);
    });
    expect(view.state.doc.toString()).toBe("元の本文\n");

    await act(async () => {
      answerPatch(jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"));
    });
    await waitFor(
      () => (host.querySelector('[role="status"]')?.textContent ?? "").startsWith("保存済み"),
      "status returned to synced after 503 on reverted body",
    );
    expect(host.querySelector('[role="status"]')?.textContent ?? "").not.toContain("サーバー待ち");
    let clearedRecord = false;
    await waitFor(() => clearedRecord, "unsynced record cleared", {
      tick: async () => {
        clearedRecord = (await loadUnsyncedChange(id)) === undefined;
        await act(() => wait(10));
      },
    });
    expect(alertText(host)).not.toContain("サーバーに一時的に接続できません");
  });

  it("clears backoff and saves promptly after a non-conflicting remote merge", async () => {
    const id = "blog/merge-clears-backoff.md";
    await clearUnsyncedChange(id);
    const initial = makeDoc({ id, body: "初期\n", revision: "rev-1" });
    let failFirst = true;
    const { client, patchCalls } = createFakeClient(async (input) => {
      if (failFirst) {
        failFirst = false;
        return jsonErr(503, "UPSTREAM_UNAVAILABLE", "down");
      }
      return jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-3",
        }),
      );
    });
    const { host, container, slots } = createEditorHost();
    const root = createRoot(container);
    const editorHandleRef = {
      current: null as import("@atomic-editor/editor").AtomicCodeMirrorEditorHandle | null,
    };
    const render = (remoteDoc: typeof initial) =>
      root.render(
        createElement(ArticleEditor, {
          articleId: id,
          articleType: "blog",
          remote: remoteDoc,
          client,
          syncTimings: {
            ...FAST_TIMINGS,
            remoteSaveDelayMs: 60,
            remoteSaveMaxWaitMs: 120,
            backoffInitialMs: 60_000,
            backoffMaxMs: 60_000,
          },
          editorHandleRef,
          statusSlot: slots.statusSlot,
          menuSlot: slots.menuSlot,
        }),
      );
    act(() => render(initial));
    cleanups.push(async () => {
      await act(async () => root.unmount());
      host.remove();
    });
    await waitFor(() => editorHandleRef.current !== null, "editor mounted");

    const { EditorView } = await import("@codemirror/view");
    const view = EditorView.findFromDOM(host.querySelector(".cm-content") as HTMLElement)!;
    await typeAtEnd(view, "自分");
    await waitFor(() => patchCalls.length === 1, "first PATCH hit 503");
    await waitFor(
      () => alertText(host).includes("サーバーに一時的に接続できません"),
      "backoff active",
    );

    // Non-conflicting remote update merges cleanly and must clear the 60s backoff.
    await act(async () => {
      render(makeDoc({ id, body: "別端末\n初期\n", revision: "rev-2" }));
    });
    await waitFor(() => patchCalls.length === 2, "merged save sent promptly without waiting 60s");
    expect(patchCalls[1]?.body).toBe("別端末\n初期\n自分");
  });

  it("retries with current valid frontmatter when a resent sending snapshot gets 422", async () => {
    const id = "blog/resent-422-fixed-fm.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: "本文\n", frontmatterRaw: "title: 元\nslug: ok\n" });
    await recordEdit(
      id,
      { body: "本文\n追記", frontmatterRaw: "title: 修正\nslug: ok\n" },
      remote,
      "rev-1",
      { body: remote.body, frontmatterRaw: remote.frontmatterRaw },
      { body: "本文\n旧", frontmatterRaw: "title: 旧\nslug: bad\n", revision: "rev-1" },
    );
    const { client, patchCalls } = createFakeClient(async (input) => {
      if (String(input.frontmatterRaw).includes("slug: bad")) {
        return jsonErr(422, "INVALID_FRONTMATTER", "invalid slug");
      }
      return jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      );
    });
    const { host } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 50, remoteSaveMaxWaitMs: 120 },
    });

    await waitFor(() => patchCalls.length >= 2, "retried with fixed frontmatter after 422");
    expect(String(patchCalls[0]?.frontmatterRaw)).toContain("slug: bad");
    expect(String(patchCalls[1]?.frontmatterRaw)).toContain("slug: ok");
    expect(alertText(host)).not.toContain("Frontmatter に不備がある");
  });
});
