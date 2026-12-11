// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { describe, expect, it } from "vite-plus/test";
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

const BASE_BODY = "# 見出し\n\n本文\n";

describe("ArticleEditor merges remote changes made on another device", () => {
  it("merges a non-overlapping remote edit after a 409 and saves the merged text", async () => {
    const id = "blog/merge-on-409.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: BASE_BODY, revision: "rev-1" });
    const newer = makeDoc({ id, body: "# 別端末の見出し\n\n本文\n", revision: "rev-2" });

    const { client, patchCalls } = createFakeClient(
      (input) =>
        input.revision === "rev-1"
          ? jsonErr(409, "REVISION_CONFLICT", "Conflict")
          : jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
      undefined,
      () => jsonOk(newer),
    );

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await typeAtEnd(editor.view, "追記");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs * 3));

    const merged = "# 別端末の見出し\n\n本文\n追記";
    expect(editor.handle.getMarkdown()).toBe(merged);
    expect(patchCalls.at(-1)).toMatchObject({ revision: "rev-2", body: merged });
    expect(alertText(editor.host)).not.toContain("リモートが更新されています");
  });

  it("merges a remote edit that polling delivers while the device has unsynced text", async () => {
    const id = "blog/merge-on-poll.md";
    await clearUnsyncedChange(id);
    const remote = makeDoc({ id, body: BASE_BODY, revision: "rev-1" });
    const { client, patchCalls } = createFakeClient((input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
    );
    const props = {
      articleId: id,
      articleType: "blog" as const,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 150 },
    };

    const editor = await mountEditor({ ...props, remote });
    await typeAtEnd(editor.view, "追記");
    await editor.rerender({
      ...props,
      remote: makeDoc({ id, body: "# 別端末の見出し\n\n本文\n", revision: "rev-2" }),
    });
    await act(() => wait(250));

    const merged = "# 別端末の見出し\n\n本文\n追記";
    expect(editor.handle.getMarkdown()).toBe(merged);
    expect(patchCalls).toEqual([expect.objectContaining({ revision: "rev-2", body: merged })]);
  });

  it("merges the stored device text into a remote that moved on while the article was closed", async () => {
    const id = "blog/merge-on-resume.md";
    await clearUnsyncedChange(id);
    const original = makeDoc({ id, body: BASE_BODY, revision: "rev-1" });
    await recordEdit(
      id,
      { body: `${BASE_BODY}追記`, frontmatterRaw: original.frontmatterRaw },
      original,
      "rev-1",
    );

    const editor = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id, body: "# 別端末の見出し\n\n本文\n", revision: "rev-2" }),
    });
    await act(() => wait(30));

    const merged = "# 別端末の見出し\n\n本文\n追記";
    expect(editor.handle.getMarkdown()).toBe(merged);
    expect(alertText(editor.host)).not.toContain("リモートが更新されています");
    expect(await loadUnsyncedChange(id)).toMatchObject({
      body: merged,
      baseRevision: "rev-2",
      baseBody: "# 別端末の見出し\n\n本文\n",
    });
  });

  it("does not claim the article for a merge made from restored text", async () => {
    const id = "blog/merge-restored-no-claim.md";
    await clearUnsyncedChange(id);
    const original = makeDoc({ id, body: BASE_BODY, revision: "rev-1" });
    await recordEdit(
      id,
      { body: `${BASE_BODY}追記`, frontmatterRaw: original.frontmatterRaw },
      original,
      "rev-1",
    );
    const { client, patchCalls } = createFakeClient(async (input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
    );
    const props = {
      articleId: id,
      articleType: "blog" as const,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 },
    };
    const editor = await mountEditor({ ...props, remote: original });
    expect(editor.handle.getMarkdown()).toBe(`${BASE_BODY}追記`);

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());
    const claims: Array<{ type?: string; hasUnsynced?: boolean }> = [];
    otherTab.addEventListener("message", (event: MessageEvent) => {
      claims.push(event.data as { type?: string; hasUnsynced?: boolean });
    });

    await editor.rerender({
      ...props,
      remote: makeDoc({ id, body: "# 別端末の見出し\n\n本文\n", revision: "rev-2" }),
    });
    const merged = "# 別端末の見出し\n\n本文\n追記";
    await waitFor(() => editor.handle.getMarkdown() === merged, "restored merge to adopt");

    // The adopted merge is unsynced but came from restored text, so an
    // actually-editing tab with a larger id still takes the article.
    await act(async () => {
      otherTab.postMessage({
        type: "presence",
        tabId: "\uffff-editing-tab",
        articleId: id,
        hasUnsynced: true,
      });
    });
    await waitFor(() => editor.view.state.readOnly, "merged tab to yield");
    expect(claims.some((m) => m.type === "presence" && m.hasUnsynced === true)).toBe(false);
    expect(patchCalls).toHaveLength(0);
  });
});

const OVERLAP_LOCAL = "# 見出し\n\n本文（端末）\n";
const OVERLAP_REMOTE = "# 見出し\n\n本文（別端末）\n";

function conflictView(host: HTMLElement) {
  return host.querySelector<HTMLElement>('[aria-label="競合の解決"]');
}

function clickButton(root: HTMLElement, label: string, nth = 0) {
  const button = [...root.querySelectorAll("button")].filter((b) => b.textContent === label)[nth];
  if (!button) {
    throw new Error(`button not found: ${label}`);
  }
  return act(async () => {
    button.click();
    await wait(20);
  });
}

async function openOverlappingConflict(
  id: string,
  client: ReturnType<typeof createFakeClient>["client"],
) {
  await clearUnsyncedChange(id);
  const original = makeDoc({ id, body: BASE_BODY, revision: "rev-1" });
  await recordEdit(
    id,
    { body: OVERLAP_LOCAL, frontmatterRaw: original.frontmatterRaw },
    original,
    "rev-1",
  );

  const editor = await mountEditor({
    articleId: id,
    articleType: "blog",
    remote: makeDoc({ id, body: OVERLAP_REMOTE, revision: "rev-2" }),
    client,
    syncTimings: FAST_TIMINGS,
  });
  await act(() => wait(30));
  return editor;
}

describe("conflict resolution view", () => {
  it("lets the user pick a side per conflicting hunk and saves the result", async () => {
    const id = "blog/resolve-hunk.md";
    const { client, patchCalls } = createFakeClient((input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
    );
    const editor = await openOverlappingConflict(id, client);

    const view = conflictView(editor.host);
    expect(view?.textContent).toContain("本文（端末）");
    expect(view?.textContent).toContain("本文（別端末）");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 30));
    expect(patchCalls).toHaveLength(0);

    await clickButton(view!, "両方残す");
    await clickButton(view!, "解決して保存");
    await act(() => wait(40));

    const resolved = "# 見出し\n\n本文（端末）\n本文（別端末）\n";
    expect(patchCalls).toEqual([expect.objectContaining({ revision: "rev-2", body: resolved })]);
    expect(conflictView(editor.host)).toBeNull();
    expect(editor.handle.getMarkdown()).toBe(resolved);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("claims the article when a restored conflict is resolved in this tab", async () => {
    const id = "blog/resolve-claims-lock.md";
    // The save never lands, so the resolution stays unsynced in this tab.
    const { client, patchCalls } = createFakeClient(() => new Promise<Response>(() => {}));
    const editor = await openOverlappingConflict(id, client);

    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());
    const claims: Array<{ type?: string; hasUnsynced?: boolean }> = [];
    otherTab.addEventListener("message", (event: MessageEvent) => {
      claims.push(event.data as { type?: string; hasUnsynced?: boolean });
    });

    await clickButton(conflictView(editor.host)!, "この端末を採用");
    await clickButton(conflictView(editor.host)!, "解決して保存");
    await waitFor(() => patchCalls.length === 1, "resolution save to start");
    expect(editor.handle.getMarkdown()).toBe(OVERLAP_LOCAL);
    claims.length = 0;

    await act(async () => {
      otherTab.postMessage({ type: "opened", tabId: "opening-tab", articleId: id });
    });
    await waitFor(
      () => claims.some((m) => m.type === "presence" && m.hasUnsynced === true),
      "resolved tab to claim presence",
    );
  });

  it("returns to the editor, not to a history opened before the conflict", async () => {
    const id = "blog/resolve-history.md";
    await clearUnsyncedChange(id);
    const { client } = createFakeClient(
      (input) => jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
      undefined,
      undefined,
      undefined,
      () => jsonOk([]),
    );
    const props = {
      articleId: id,
      articleType: "blog" as const,
      client,
      syncTimings: { ...FAST_TIMINGS, remoteSaveDelayMs: 5_000, remoteSaveMaxWaitMs: 5_000 },
    };
    const editor = await mountEditor({
      ...props,
      remote: makeDoc({ id, body: "本文", revision: "rev-1" }),
    });
    await typeAtEnd(editor.view, "（端末）");
    await clickButton(editor.host, "変更履歴");
    expect(editor.host.querySelector('[aria-label="変更履歴"]')).not.toBeNull();

    await editor.rerender({
      ...props,
      remote: makeDoc({ id, body: "本文（別端末）", revision: "rev-2" }),
    });
    await act(() => wait(30));
    await clickButton(conflictView(editor.host)!, "リモートを採用");
    await clickButton(conflictView(editor.host)!, "解決して保存");

    expect(conflictView(editor.host)).toBeNull();
    expect(editor.host.querySelector('[aria-label="変更履歴"]')).toBeNull();
    expect(editor.view.dom.closest("[hidden]")).toBeNull();
  });

  it("restores the choices made so far after the tab is closed mid-resolution", async () => {
    const id = "blog/resolve-resume.md";
    const { client, patchCalls } = createFakeClient((input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
    );
    const first = await openOverlappingConflict(id, client);
    await clickButton(conflictView(first.host)!, "リモートを採用");
    await first.close();

    const second = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: makeDoc({ id, body: OVERLAP_REMOTE, revision: "rev-2" }),
      client,
      syncTimings: FAST_TIMINGS,
    });
    await act(() => wait(30));

    const view = conflictView(second.host)!;
    const chosen = [...view.querySelectorAll("button")].find(
      (b) => b.textContent === "リモートを採用",
    );
    expect(chosen?.getAttribute("aria-pressed")).toBe("true");

    // Taking the remote side everywhere leaves nothing to send.
    await clickButton(view, "解決して保存");
    expect(patchCalls).toHaveLength(0);
    expect(second.handle.getMarkdown()).toBe(OVERLAP_REMOTE);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });

  it("merges the resolution again when the remote moved on while resolving", async () => {
    const id = "blog/resolve-409.md";
    const newest = makeDoc({ id, body: "# 三台目の見出し\n\n本文（別端末）\n", revision: "rev-3" });
    const { client, patchCalls } = createFakeClient(
      (input) =>
        input.revision === "rev-2"
          ? jsonErr(409, "REVISION_CONFLICT", "Conflict")
          : jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-4" })),
      undefined,
      () => jsonOk(newest),
    );
    const editor = await openOverlappingConflict(id, client);

    await clickButton(conflictView(editor.host)!, "この端末を採用");
    await clickButton(conflictView(editor.host)!, "解決して保存");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs * 3));

    // The resolution kept "本文（端末）" against rev-2; rev-3 only changed the heading.
    const merged = "# 三台目の見出し\n\n本文（端末）\n";
    expect(conflictView(editor.host)).toBeNull();
    expect(editor.handle.getMarkdown()).toBe(merged);
    expect(patchCalls.at(-1)).toMatchObject({ revision: "rev-3", body: merged });
  });

  it("accepts hand-edited text for a hunk", async () => {
    const id = "blog/resolve-manual.md";
    const { client, patchCalls } = createFakeClient((input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
    );
    const editor = await openOverlappingConflict(id, client);
    const view = conflictView(editor.host)!;

    await clickButton(view, "手で編集");
    const textarea = view.querySelector("textarea")!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setValue?.call(textarea, "本文（手で統合）\n");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(20);
    });
    await clickButton(view, "解決して保存");

    expect(patchCalls).toEqual([
      expect.objectContaining({ body: "# 見出し\n\n本文（手で統合）\n" }),
    ]);
  });

  it("drops a stored resolution once the device text it was made from is gone", async () => {
    const id = "blog/resolve-stale.md";
    const { client } = createFakeClient((input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
    );
    const first = await openOverlappingConflict(id, client);
    await first.close();

    // Another session settled the conflict and then typed something new on rev-2.
    const current = makeDoc({ id, body: OVERLAP_REMOTE, revision: "rev-2" });
    await clearUnsyncedChange(id);
    await recordEdit(
      id,
      { body: `${OVERLAP_REMOTE}新しい編集`, frontmatterRaw: current.frontmatterRaw },
      current,
      "rev-2",
    );

    const second = await mountEditor({
      articleId: id,
      articleType: "blog",
      remote: current,
      client,
    });
    await act(() => wait(30));

    expect(conflictView(second.host)).toBeNull();
    expect(second.handle.getMarkdown()).toBe(`${OVERLAP_REMOTE}新しい編集`);
  });

  it("does not resolve while another tab holds unsynced edits of the same article", async () => {
    const id = "blog/resolve-other-tab.md";
    const { client, patchCalls } = createFakeClient((input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-3" })),
    );
    const editor = await openOverlappingConflict(id, client);
    const otherTab = new BroadcastChannel("cms-article-sync");
    cleanups.push(() => otherTab.close());
    await act(async () => {
      // Sorts before any generated tab id, so this tab yields the article.
      otherTab.postMessage({ type: "local-edit", tabId: "\u0000-tab-editing", articleId: id });
      await wait(20);
    });

    await clickButton(conflictView(editor.host)!, "この端末を採用");
    await clickButton(conflictView(editor.host)!, "解決して保存");

    expect(patchCalls).toHaveLength(0);
    expect(conflictView(editor.host)).not.toBeNull();
    // The disabled save button says why (another tab holds the article), the
    // choices are still explained as device-saved, and there is no exit that
    // leaves the conflict dangling (ADR-060 §4).
    expect(conflictView(editor.host)?.textContent).toContain(
      "別タブで同じ記事を編集中のため、解決して保存できません。",
    );
    expect(conflictView(editor.host)?.textContent).toContain(
      "選んだ内容はこの端末に自動で保存されます。",
    );
    expect(conflictView(editor.host)?.textContent).not.toContain("後で解決する");
  });

  it("catches up with a remote that moved on while the conflict view was open", async () => {
    const id = "blog/resolve-catch-up.md";
    const { client, patchCalls } = createFakeClient((input) =>
      jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-4" })),
    );
    const editor = await openOverlappingConflict(id, client);

    const newest = makeDoc({ id, body: "# 三台目の見出し\n\n本文（別端末）\n", revision: "rev-3" });
    await editor.rerender({
      articleId: id,
      articleType: "blog",
      remote: newest,
      client,
      syncTimings: FAST_TIMINGS,
    });
    await act(() => wait(20));

    await clickButton(conflictView(editor.host)!, "リモートを採用");
    await clickButton(conflictView(editor.host)!, "解決して保存");
    await act(() => wait(FAST_TIMINGS.remoteSaveDelayMs + 40));

    expect(editor.handle.getMarkdown()).toBe(newest.body);
    expect(patchCalls).toHaveLength(0);
    expect(await loadUnsyncedChange(id)).toBeUndefined();
  });
});
