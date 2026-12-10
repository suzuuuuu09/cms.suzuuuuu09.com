// @vitest-environment happy-dom
import "fake-indexeddb/auto";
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

type Responder = (body: Record<string, unknown>) => Response;

async function openEditor(
  id: string,
  { patch, duplicate }: { patch: Responder; duplicate: Responder },
) {
  await clearUnsyncedChange(id);
  const onDuplicateRequest = vi.fn(duplicate);
  const onArticleDuplicated = vi.fn();
  const { client, patchCalls } = createFakeClient(
    patch,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    onDuplicateRequest,
  );
  const { view, host } = await mountEditor({
    articleId: id,
    articleType: "blog",
    remote: makeDoc({ id }),
    hasDraft: true,
    client,
    syncTimings: SLOW_REMOTE,
    onArticleDuplicated,
  });
  return { view, host, patchCalls, onDuplicateRequest, onArticleDuplicated };
}

function buttonNamed(host: HTMLElement, name: string) {
  return [...host.querySelectorAll("button")].find((button) => button.textContent === name);
}

async function fill(input: HTMLInputElement | undefined, value: string) {
  await act(async () => {
    // React tracks the value property, so the native setter is what it notices.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function duplicateAs(host: HTMLElement, slug: string, title?: string) {
  await act(async () => buttonNamed(host, "複製")?.click());
  const [slugInput, titleInput] = host.querySelectorAll<HTMLInputElement>("dialog[open] input");
  expect([slugInput?.value, titleInput?.value]).toEqual(["", "Autosync Title"]);

  await fill(slugInput, slug);
  if (title !== undefined) {
    await fill(titleInput, title);
  }
  await act(async () => {
    buttonNamed(host, "複製する")?.click();
    await wait(50);
  });
}

describe("duplicating an article from the editor", () => {
  it("saves unsynced edits first, then opens the copy of what was saved", async () => {
    const id = "blog/duplicate-flush.md";
    const copy = makeDoc({ id: "blog/copy.md", slug: "copy", revision: "copy-rev" });
    const editor = await openEditor(id, {
      patch: (input) => jsonOk(makeDoc({ id, body: String(input.body), revision: "rev-2" })),
      duplicate: () => jsonOk(copy, 201),
    });

    await typeAtEnd(editor.view, "追記");
    await duplicateAs(editor.host, "copy");

    expect(editor.patchCalls).toHaveLength(1);
    expect(editor.onDuplicateRequest).toHaveBeenCalledWith({ id, revision: "rev-2", slug: "copy" });
    expect(editor.onArticleDuplicated).toHaveBeenCalledWith(copy);
  });

  it("does not duplicate when the unsynced edits cannot reach GitHub", async () => {
    const editor = await openEditor("blog/duplicate-save-fails.md", {
      patch: () => jsonErr(503, "UPSTREAM_UNAVAILABLE", "down"),
      duplicate: () => expect.unreachable("duplicate must not be sent"),
    });

    await typeAtEnd(editor.view, "追記");
    await duplicateAs(editor.host, "copy");

    expect(editor.onDuplicateRequest).not.toHaveBeenCalled();
    expect(alertText(editor.host)).toContain("複製を中止しました");
  });

  it("sends a changed title and keeps the input when the slug is taken", async () => {
    const id = "blog/duplicate-taken.md";
    const editor = await openEditor(id, {
      patch: () => expect.unreachable("nothing to save"),
      duplicate: () => jsonErr(409, "SLUG_ALREADY_USED", "used"),
    });

    await duplicateAs(editor.host, "taken", "続編");

    expect(editor.onDuplicateRequest).toHaveBeenCalledWith({
      id,
      revision: "rev-1",
      slug: "taken",
      title: "続編",
    });
    expect(alertText(editor.host)).toContain("別の記事で使われています");
    expect(editor.host.querySelector<HTMLInputElement>("dialog[open] input")?.value).toBe("taken");
    expect(editor.onArticleDuplicated).not.toHaveBeenCalled();
  });
});
