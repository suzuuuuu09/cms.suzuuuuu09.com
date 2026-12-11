// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { undo } from "@codemirror/commands";
import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { classifySyncError } from "@/lib/sync-polling";
import { clearUnsyncedChange, loadUnsyncedChange, recordEdit } from "@/lib/unsynced-changes";
import {
  alertText,
  cleanups,
  createFakeClient,
  FAST_TIMINGS,
  jsonErr,
  jsonOk,
  makeDoc,
  mountEditor,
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
    // ADR-086: the status names GitHub and stamps the save time (HH:mm).
    expect(host.textContent).toMatch(/GitHub と一致（\d{2}:\d{2} 保存）/);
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

    // Edit while the first PATCH is still in flight; must not start a second concurrent PATCH.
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

  it("saves immediately on manual button or Cmd/Ctrl+S and skips request when already synced", async () => {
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

    const saveBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("保存"),
    );
    expect(saveBtn).toBeDefined();

    // No local diff -> manual save does not hit API.
    await act(async () => {
      saveBtn?.click();
      await wait(20);
    });
    expect(patchCalls).toHaveLength(0);

    // Ctrl+S keeps the edit on this device and leaves GitHub to the autosave (ADR-098).
    await typeAtEnd(view, "手動");
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }),
      );
      await wait(30);
    });
    expect(patchCalls).toHaveLength(0);
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}手動`);

    // The button still commits at once.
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
    const { client: conflictClient, patchCalls: conflictCalls } = createFakeClient(() =>
      jsonErr(409, "REVISION_CONFLICT", "Conflict"),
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
    expect(alertText(first.host)).toContain("リモートが更新されています");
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

    // Online event cancels the 60s retry-after wait and retries immediately.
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

      // The backoff (60-second Retry-After / 5-second initial delay) must
      // survive: the finally of the failed save used to restart the 70ms
      // periodic delay and burn through it.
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

    // Non-composing remote update applies immediately and does not trigger local/remote save.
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

    // Simulate IME composition active: remote update must wait until composition ends.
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
    await act(async () => {
      mounted.view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
      await wait(20);
    });
    expect(mounted.handle.getMarkdown()).toBe("CLI再更新\n");
    expect(patchCalls).toHaveLength(0);
  });

  it("warns and pauses auto-save when another tab edits the same article via BroadcastChannel", async () => {
    const id = "blog/multitab.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );

    const { host, view } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "other-tab", articleId: id });
      await wait(20);
    });

    expect(alertText(host)).toContain("別タブ");

    await typeAtEnd(view, "自タブ");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 60));
    // Auto-save stays paused while another tab is editing.
    expect(patchCalls).toHaveLength(0);

    // Once the other tab completes sync, revision follows and pause clears.
    await act(async () => {
      otherTab.postMessage({
        type: "synced",
        tabId: "other-tab",
        articleId: id,
        doc: makeDoc({ id, body: "他タブ保存\n", revision: "rev-2" }),
      });
      await wait(20);
    });

    expect(alertText(host)).not.toContain("別タブ");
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
    expect(matched.host.textContent).toContain("GitHub と一致");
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
    // Still missing on remote: must show missing state and list guidance, not "GitHub と一致".
    expect(dirty.host.textContent).toContain("リモートに記事なし");
    expect(dirty.host.textContent).not.toContain("GitHub と一致");
    expect(dirty.host.querySelector('a[href="/edit"]')).not.toBeNull();
    expect(alertText(dirty.host)).toContain("削除または移動されました");
  });

  it("detects another tab opening the same article, preserves IndexedDB while other tab edits, and clears stale badge on matched resume", async () => {
    const id = "blog/tab-open-and-idb.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}他タブの保存`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );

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

    // Another tab opens idle -> status message shows.
    await act(async () => {
      otherTab.postMessage({ type: "opened", tabId: "tab-idle", articleId: id });
      await wait(20);
    });
    // The save-status badge is also a status region now (aria-live), so the
    // other-tab notice is found among the statuses rather than assumed first.
    const statusText = [...tabB.host.querySelectorAll('[role="status"]')]
      .map((node) => node.textContent)
      .join("\n");
    expect(statusText).toContain("別タブ");

    // Another tab has unsynced edits -> alert shows and local typing must not overwrite IndexedDB.
    await act(async () => {
      otherTab.postMessage({
        type: "presence",
        // Sorts before any generated tab id, so this tab yields the article.
        tabId: "\u0000-tab-editing",
        articleId: id,
        hasUnsynced: true,
      });
      await wait(20);
    });
    // ADR-086 Decision 2: the editor is read-only and the banner above the
    // body says why, instead of the old top-bar pause warning.
    expect(alertText(tabB.host)).toContain("このタブでは編集できません");
    expect(tabB.view.state.readOnly).toBe(true);

    await typeAtEnd(tabB.view, "上書きしてはいけない文");
    await act(() => wait(FAST_TIMINGS.localSaveMaxWaitMs + 40));
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}他タブの保存`);
    await tabB.close();

    // Reopen when local matches remote -> clears IndexedDB and notifies onUnsyncedChange(id, false).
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

  it("accepts no input while another tab holds the article, and edits again once it lets go", async () => {
    // ADR-086 Decision 2 replaces ADR-060 §5: input typed while locked is not
    // stored for later; the editor is read-only until the lock releases.
    const id = "blog/other-tab-released.md";
    await clearUnsyncedChange(id);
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
    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "other-tab", articleId: id });
      await wait(20);
    });
    expect(view.state.readOnly).toBe(true);

    await typeAtEnd(view, "自タブ");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
    expect(handle.getMarkdown()).toBe(remote.body);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
    expect(patchCalls).toHaveLength(0);

    await act(async () => {
      otherTab.postMessage({ type: "cleared", tabId: "other-tab", articleId: id });
      await wait(20);
    });
    expect(view.state.readOnly).toBe(false);

    await typeAtEnd(view, "解錠後");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
    expect((await loadUnsyncedChange(id))?.body).toBeUndefined();
    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}解錠後`);
  });

  it("keeps input typed before yielding to a lower-id tab on screen, flagged unsaved and copyable", async () => {
    // ADR-086 Decision 2 (review amendment): both tabs typed before hearing of
    // each other, so the lower tab id keeps the article. This tab (higher id)
    // becomes read-only, but its just-typed input is not discarded: it stays
    // visible, is flagged as not yet saved, and can be copied out.
    const id = "blog/yield-keeps-input.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const { view, host, handle } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      // Long local-save windows keep the typed text in memory only, exactly
      // the not-yet-in-IndexedDB state the amendment covers.
      syncTimings: { ...FAST_TIMINGS, localSaveDelayMs: 10_000, localSaveMaxWaitMs: 10_000 },
    });
    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await typeAtEnd(view, "譲る前の入力");
    expect(await loadUnsyncedChange(id)).toBeUndefined();

    // "\u0000-owner" sorts before any generated tab id, so this tab yields.
    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "\u0000-owner", articleId: id });
      await wait(30);
    });

    expect(view.state.readOnly).toBe(true);
    expect(handle.getMarkdown()).toBe(`${remote.body}譲る前の入力`);
    expect(alertText(host)).toContain("このタブの入力はまだ保存されていません");
    expect(await loadUnsyncedChange(id)).toBeUndefined();
    expect(patchCalls).toHaveLength(0);

    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const copyButton = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("本文と Frontmatter をコピー"),
    );
    expect(copyButton).toBeDefined();
    await act(async () => {
      copyButton?.click();
      await wait(20);
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copied).toContain("譲る前の入力");
    expect(copied).toContain(remote.frontmatterRaw.trim());

    // Once the owner lets go, this tab can edit again and the text is still there.
    await act(async () => {
      otherTab.postMessage({ type: "cleared", tabId: "\u0000-owner", articleId: id });
      await wait(20);
    });
    expect(view.state.readOnly).toBe(false);
    expect(handle.getMarkdown()).toBe(`${remote.body}譲る前の入力`);

    // The release above was a plain "cleared", not a synced remote: the kept
    // input must now enter the ordinary save flow — onto this device, then to
    // GitHub — instead of dying in memory when the copy-out banner goes away.
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 80));
    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}譲る前の入力`);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("stops waiting for another tab that went silent without saying goodbye", async () => {
    const id = "blog/other-tab-crashed.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const { view, host, handle } = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, otherTabTimeoutMs: 150 },
    });
    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());

    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "crashed-tab", articleId: id });
      await wait(20);
    });
    // Typed while locked: read-only, so it never reaches the document.
    await typeAtEnd(view, "取り残さない");
    expect(alertText(host)).toContain("別タブ");
    expect(handle.getMarkdown()).toBe(remote.body);

    await act(() => wait(300));

    expect(alertText(host)).not.toContain("別タブ");
    expect(view.state.readOnly).toBe(false);
    await typeAtEnd(view, "再入力");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));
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

  it("keeps the edits under the recreated article when saving into it fails", async () => {
    const id = "blog/recreate-patch-fails.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}失いたくない`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const recreatedId = "blog/recreate-patch-fails-2.md";
    const onArticleRecreated = vi.fn();
    const { client } = createFakeClient(
      async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down"),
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
    });

    const recreateBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    await act(async () => {
      recreateBtn?.click();
      await wait(40);
    });

    expect(onArticleRecreated).toHaveBeenCalledWith(expect.objectContaining({ id: recreatedId }));
    expect((await loadUnsyncedChange(recreatedId))?.body).toBe(`${remote.body}失いたくない`);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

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

  it("keeps the edits when recreating under the same id fails to save into the new draft", async () => {
    const id = "blog/recreate-same-id.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}同じIDで残す`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const onArticleRecreated = vi.fn();
    const { client } = createFakeClient(
      async () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "Down"),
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

    const recreateBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    await act(async () => {
      recreateBtn?.click();
      await wait(40);
    });

    expect(onArticleRecreated).toHaveBeenCalled();
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}同じIDで残す`);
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
      onUnsyncedChange,
    });

    const recreateBtn = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("新しい記事として再作成"),
    );
    await act(async () => {
      recreateBtn?.click();
      await wait(40);
    });

    // The edits are recorded under the recreated draft but not yet on GitHub:
    // the editor must not claim they match, and auto-save must retry.
    expect(patchCalls).toHaveLength(1);
    expect((await loadUnsyncedChange(id))?.body).toBe(`${remote.body}同じIDで再送`);
    expect(host.textContent).not.toContain("GitHub と一致");
    expect(onUnsyncedChange.mock.calls.at(-1)).toEqual([id, true]);

    // The page now hands back the recreated draft (no longer missing), which
    // is what lifts the missing guard and lets the retry go out.
    await rerender({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id, body: "## 概要\n", revision: "rev-new-1" }),
      remoteMissing: false,
      client,
      syncTimings: FAST_TIMINGS,
      onUnsyncedChange,
    });
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 160));
    expect(patchCalls.length).toBeGreaterThanOrEqual(2);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("records the edits under the new id when the follow-up patch throws a network error", async () => {
    const id = "blog/recreate-network.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}ネットワークでも残す`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const recreatedId = "blog/recreate-network-2.md";
    const onArticleRecreated = vi.fn();
    const onUnsyncedChange = vi.fn();
    let patchAttempts = 0;
    const { client } = createFakeClient(
      async (input) => {
        patchAttempts += 1;
        if (patchAttempts === 1) {
          throw new Error("network down");
        }
        return jsonOk(
          makeDoc({ id: recreatedId, body: String(input.body), revision: "rev-new-2" }),
        );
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
    expect((await loadUnsyncedChange(recreatedId))?.body).toBe(
      `${remote.body}ネットワークでも残す`,
    );
    expect(await loadUnsyncedChange(id)).toBeUndefined();
    expect(onUnsyncedChange.mock.calls).toContainEqual([recreatedId, true]);
    expect(onUnsyncedChange.mock.calls).toContainEqual([id, false]);
    expect(host.textContent).not.toContain("GitHub と一致");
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

    // Polling hands the article back (no recreate happened): only the
    // recreate path gets the missing-guard-lift retry route.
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
    // "\uffff" sorts after any generated tab id, so this tab wins the tie.
    await act(async () => {
      otherTab.postMessage({ type: "local-edit", tabId: "\uffff-other", articleId: id });
      await wait(FAST_TIMINGS.remoteSaveDelayMs + 40);
    });

    expect(patchCalls.at(-1)?.body).toBe(`${remote.body}先に入力`);
  });

  // The next tab-sync client created while the stub is installed takes this
  // id; restored in a finally by the caller.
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

  const expectRestoringTabYieldsToEditingTab = async (
    editingTabId: string,
    restoringTabId: string,
    id: string,
  ) => {
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    // Both timers must outlast the test, or the editing tab's max-wait save
    // syncs (and unlocks the restoring tab) before the assertions run.
    const syncTimings = { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 };

    const editingTab = await mountAsTab(editingTabId, {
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
    await waitFor(() => restoringTab.view.state.readOnly, "restoring tab to become read-only");

    // The second tab restored the editing tab's text from IndexedDB without
    // typing anything itself, so exactly the editing tab stays editable.
    expect(restoringTab.handle.getMarkdown()).toBe(`${remote.body}編集中タブの入力`);
    expect(editingTab.view.state.readOnly).toBe(false);
    expect(restoringTab.view.state.readOnly).toBe(true);
    expect(alertText(restoringTab.host)).toContain("このタブでは編集できません");
    expect(alertText(editingTab.host)).not.toContain("このタブでは編集できません");
    expect(patchCalls).toHaveLength(0);
  };

  it("keeps the editing tab editable when a tab with a smaller id restores its unsynced text", async () => {
    await expectRestoringTabYieldsToEditingTab(
      "tab-m-editing",
      "tab-a-restoring",
      "blog/restore-smaller-id.md",
    );
  });

  it("keeps the editing tab editable when a tab with a larger id restores its unsynced text", async () => {
    await expectRestoringTabYieldsToEditingTab(
      "tab-m-editing",
      "tab-z-restoring",
      "blog/restore-larger-id.md",
    );
  });

  it("does not let text restored from IndexedDB win the tie-break against an editing tab", async () => {
    const id = "blog/restored-loses-tiebreak.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    await recordEdit(
      id,
      { body: `${remote.body}復元された入力`, frontmatterRaw: remote.frontmatterRaw },
      remote,
      remote.revision,
    );
    const { client } = createFakeClient(async () => jsonOk(remote));
    const mounted = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 },
    });
    // Restore happened, but nothing was typed in this tab.
    expect(mounted.handle.getMarkdown()).toBe(`${remote.body}復元された入力`);

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());
    const claims: Array<{ type?: string; hasUnsynced?: boolean }> = [];
    otherTab.addEventListener("message", (event: MessageEvent) => {
      claims.push(event.data as { type?: string; hasUnsynced?: boolean });
    });

    // "\uffff" sorts after any generated tab id, so the id tie-break alone
    // would let this restored-only tab keep the article. It must yield
    // instead, because the other tab is the one actually editing.
    await act(async () => {
      otherTab.postMessage({ type: "opened", tabId: "\uffff-editing-tab", articleId: id });
    });
    await waitFor(() => claims.some((m) => m.type === "presence"), "restored tab to answer opened");
    expect(claims.some((m) => m.type === "presence" && m.hasUnsynced === true)).toBe(false);

    await act(async () => {
      otherTab.postMessage({
        type: "presence",
        tabId: "\uffff-editing-tab",
        articleId: id,
        hasUnsynced: true,
      });
    });
    await waitFor(() => mounted.view.state.readOnly, "restored tab to yield");
    expect(alertText(mounted.host)).toContain("このタブでは編集できません");
    expect(claims.some((m) => m.type === "presence" && m.hasUnsynced === true)).toBe(false);
  });

  it("does not resend restored text when the editing tab lets go", async () => {
    const id = "blog/restored-not-resent.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const restoredBody = `${remote.body}復元された入力`;
    await recordEdit(
      id,
      { body: restoredBody, frontmatterRaw: remote.frontmatterRaw },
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
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 400, remoteSaveMaxWaitMs: 400 },
    });
    expect(mounted.handle.getMarkdown()).toBe(restoredBody);

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());
    const seen: Array<{ type?: string; hasUnsynced?: boolean }> = [];
    otherTab.addEventListener("message", (event: MessageEvent) => {
      seen.push(event.data as { type?: string; hasUnsynced?: boolean });
    });

    await act(async () => {
      otherTab.postMessage({
        type: "presence",
        tabId: "\u0000-editing-tab",
        articleId: id,
        hasUnsynced: true,
      });
    });
    await waitFor(() => mounted.view.state.readOnly, "restored tab to yield");
    seen.length = 0;

    await act(async () => {
      otherTab.postMessage({ type: "cleared", tabId: "\u0000-editing-tab", articleId: id });
    });
    await waitFor(() => !mounted.view.state.readOnly, "lock to lift");
    // A resume would claim and autosave within the remote-save window.
    await act(() => wait(400 + 80));

    expect(patchCalls).toHaveLength(0);
    expect(
      seen.some(
        (m) => m.type === "local-edit" || (m.type === "presence" && m.hasUnsynced === true),
      ),
    ).toBe(false);
    expect((await loadUnsyncedChange(id))?.body).toBe(restoredBody);
  });

  it("claims the lock after a frontmatter-only edit in this tab", async () => {
    const id = "blog/frontmatter-claims-lock.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id });
    const { client } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
    );
    const mounted = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 },
    });

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());
    const claims: Array<{ type?: string; hasUnsynced?: boolean }> = [];
    otherTab.addEventListener("message", (event: MessageEvent) => {
      claims.push(event.data as { type?: string; hasUnsynced?: boolean });
    });

    const titleInput = mounted.host.querySelector<HTMLInputElement>("#frontmatter-title")!;
    expect(titleInput).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        titleInput,
        "新しいタイトル",
      );
      titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    let flushedFrontmatter: string | undefined;
    await waitFor(
      () => flushedFrontmatter?.includes("新しいタイトル") ?? false,
      "frontmatter edit to flush",
      {
        tick: async () => {
          flushedFrontmatter = (await loadUnsyncedChange(id))?.frontmatterRaw;
          await act(() => wait(10));
        },
      },
    );
    // Only the frontmatter changed; the body is still the remote text.
    expect(mounted.handle.getMarkdown()).toBe(remote.body);

    await act(async () => {
      otherTab.postMessage({ type: "opened", tabId: "opening-tab", articleId: id });
    });
    await waitFor(
      () => claims.some((m) => m.type === "presence" && m.hasUnsynced === true),
      "frontmatter edit to claim presence",
    );
  });

  it("forgets local-edit claims when switching articles", async () => {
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

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());
    const claims: Array<{ type?: string; hasUnsynced?: boolean }> = [];
    otherTab.addEventListener("message", (event: MessageEvent) => {
      claims.push(event.data as { type?: string; hasUnsynced?: boolean });
    });
    // "\uffff" sorts after any generated tab id: a stale claim from the first
    // article would win the tie-break here, a reset one must yield.
    await act(async () => {
      otherTab.postMessage({
        type: "presence",
        tabId: "\uffff-editing-tab",
        articleId: secondId,
        hasUnsynced: true,
      });
    });
    await waitFor(
      () => alertText(mounted.host).includes("このタブでは編集できません"),
      "switched editor to yield",
    );
    expect(claims.some((m) => m.type === "presence" && m.hasUnsynced === true)).toBe(false);
  });
});

describe("classifySyncError", () => {
  it("stops syncing on 403 instead of retrying, as access will not come back by itself", () => {
    expect(classifySyncError({ status: 403, code: "FORBIDDEN" })).toEqual({ kind: "auth" });
  });
});
