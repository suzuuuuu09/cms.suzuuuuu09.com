// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { act } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { markdownLink } from "@/lib/link-title";
import { clearUnsyncedChange } from "@/lib/unsynced-changes";
import { createFakeClient, FAST_TIMINGS, jsonOk, makeDoc, mountEditor } from "./editor-harness";
import { wait } from "./test-utils";

const URL_TEXT = "https://example.com/page";

type LinkTitleHandler = (url: string) => Promise<Response> | Response;

async function mountWithTitles(id: string, handler: LinkTitleHandler, body = "# 見出し\n\n本文\n") {
  await clearUnsyncedChange(id);
  const remote = makeDoc({ id, body });
  const titleCalls: string[] = [];
  const { client } = createFakeClient(
    async (input) =>
      jsonOk(
        makeDoc({
          id,
          body: String(input.body),
          frontmatterRaw: String(input.frontmatterRaw),
          revision: "rev-2",
        }),
      ),
    undefined,
    undefined,
    undefined,
    (url) => {
      if (url.pathname === "/api/link-title") {
        const target = url.searchParams.get("url") ?? "";
        titleCalls.push(target);
        return handler(target);
      }
      return jsonOk(null);
    },
  );
  const mounted = await mountEditor({
    articleId: id,
    articleType: "blog",
    remote,
    client,
    syncTimings: FAST_TIMINGS,
  });
  return { ...mounted, titleCalls };
}

async function moveCursor(
  view: { dispatch: (spec: { selection: { anchor: number } }) => void },
  pos: number,
) {
  await act(async () => {
    view.dispatch({ selection: { anchor: pos } });
  });
}

async function pasteText(view: { contentDOM: HTMLElement }, text: string): Promise<Event> {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      files: [],
      getData: (format: string) => (format === "text/plain" ? text : ""),
    },
  });
  await act(async () => {
    view.contentDOM.dispatchEvent(event);
  });
  return event;
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("link title on paste (ADR-076)", () => {
  it("escapes backslash and brackets in a fetched title", () => {
    expect(markdownLink("A ] B [C] \\ D", URL_TEXT)).toBe(
      "[A \\] B \\[C\\] \\\\ D](https://example.com/page)",
    );
  });

  it("replaces a pasted URL with a Markdown link once the title arrives", async () => {
    const { view, titleCalls } = await mountWithTitles("blog/link-title-paste.md", () =>
      jsonOk({ title: "Example Page" }),
    );
    // Cursor right after 本文 in "# 見出し\n\n本文\n".
    await moveCursor(view, 9);

    const event = await pasteText(view, URL_TEXT);
    expect(event.defaultPrevented).toBe(true);
    await act(() => wait(30));

    expect(titleCalls).toEqual([URL_TEXT]);
    expect(view.state.doc.toString()).toBe(
      "# 見出し\n\n本文[Example Page](https://example.com/page)\n",
    );
  });

  it("keeps the pasted URL when no title is available", async () => {
    const { view, titleCalls } = await mountWithTitles("blog/link-title-null.md", () =>
      jsonOk({ title: null }),
    );
    await moveCursor(view, 9);

    await pasteText(view, URL_TEXT);
    await act(() => wait(30));

    expect(titleCalls).toEqual([URL_TEXT]);
    expect(view.state.doc.toString()).toBe(`# 見出し\n\n本文${URL_TEXT}\n`);
  });

  it("replaces the selection with the link instead of keeping its text", async () => {
    const { view } = await mountWithTitles("blog/link-title-selection.md", () =>
      jsonOk({ title: "Example Page" }),
    );
    await act(async () => {
      // Select 本文 (positions 7..9).
      view.dispatch({ selection: { anchor: 7, head: 9 } });
    });

    await pasteText(view, URL_TEXT);
    await act(() => wait(30));

    expect(view.state.doc.toString()).toBe(
      "# 見出し\n\n[Example Page](https://example.com/page)\n",
    );
  });

  it("pastes the URL plainly on Ctrl+Shift+V without fetching a title", async () => {
    const { view, titleCalls } = await mountWithTitles("blog/link-title-plain.md", () =>
      jsonOk({ title: "Example Page" }),
    );
    await moveCursor(view, 9);

    await act(async () => {
      view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", { key: "V", ctrlKey: true, shiftKey: true, bubbles: true }),
      );
    });
    await pasteText(view, URL_TEXT);
    await act(() => wait(20));

    // Not intercepted: the editor's default paste inserts the URL as-is.
    expect(titleCalls).toEqual([]);
    expect(view.state.doc.toString()).toBe(`# 見出し\n\n本文${URL_TEXT}\n`);
  });

  it("does not fetch a title for a paste inside a code fence", async () => {
    const body = "# 見出し\n\n```\nconst a = 1;\n```\n";
    const { view, titleCalls } = await mountWithTitles(
      "blog/link-title-code.md",
      () => jsonOk({ title: "Example Page" }),
      body,
    );
    const pos = body.indexOf("const") + 2;
    await moveCursor(view, pos);

    await pasteText(view, URL_TEXT);
    await act(() => wait(20));

    expect(titleCalls).toEqual([]);
    expect(view.state.doc.toString()).toBe(`${body.slice(0, pos)}${URL_TEXT}${body.slice(pos)}`);
  });

  it("leaves a paste right after `](` to the default paste", async () => {
    const body = "[リンク](";
    const { view, titleCalls } = await mountWithTitles(
      "blog/link-title-after-paren.md",
      () => jsonOk({ title: "Example Page" }),
      body,
    );
    await moveCursor(view, body.length);

    await pasteText(view, URL_TEXT);
    await act(() => wait(20));

    expect(titleCalls).toEqual([]);
    expect(view.state.doc.toString()).toBe(`${body}${URL_TEXT}`);
  });

  it("leaves non-URL text to the default paste", async () => {
    const { view, titleCalls } = await mountWithTitles("blog/link-title-text.md", () =>
      jsonOk({ title: "Example Page" }),
    );
    await moveCursor(view, 9);

    await pasteText(view, "ただの文章です");
    await act(() => wait(20));

    expect(titleCalls).toEqual([]);
    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文ただの文章です\n");
  });

  it("still replaces at the right place when typing before the URL while resolving", async () => {
    const gate = deferred<Response>();
    const { view, titleCalls } = await mountWithTitles("blog/link-title-shift.md", () =>
      gate.promise.then(() => jsonOk({ title: "Example Page" })),
    );
    await moveCursor(view, 9);

    await pasteText(view, URL_TEXT);
    expect(view.state.doc.toString()).toBe(`# 見出し\n\n本文${URL_TEXT}\n`);
    expect(titleCalls).toEqual([URL_TEXT]);

    await act(async () => {
      view.dispatch({ changes: { from: 0, to: 0, insert: "前：" }, selection: { anchor: 2 } });
    });
    await act(async () => {
      gate.resolve(jsonOk({ title: "Example Page" }));
      await wait(30);
    });

    expect(view.state.doc.toString()).toBe(
      "前：# 見出し\n\n本文[Example Page](https://example.com/page)\n",
    );
  });

  it("does not replace when the user edits the URL while resolving", async () => {
    const gate = deferred<Response>();
    const { view } = await mountWithTitles("blog/link-title-edited.md", () =>
      gate.promise.then(() => jsonOk({ title: "Example Page" })),
    );
    await moveCursor(view, 9);

    await pasteText(view, URL_TEXT);
    const start = view.state.doc.toString().indexOf(URL_TEXT);
    await act(async () => {
      view.dispatch({ changes: { from: start + 1, to: start + 1, insert: "X" } });
    });
    await act(async () => {
      gate.resolve(jsonOk({ title: "Example Page" }));
      await wait(30);
    });

    const doc = view.state.doc.toString();
    expect(doc).toContain("hXttps://example.com/page");
    expect(doc).not.toContain("[Example Page](");
  });

  it("escapes brackets in a fetched title when replacing", async () => {
    const { view } = await mountWithTitles("blog/link-title-escape.md", () =>
      jsonOk({ title: "A ] B" }),
    );
    await moveCursor(view, 9);

    await pasteText(view, URL_TEXT);
    await act(() => wait(30));

    expect(view.state.doc.toString()).toBe("# 見出し\n\n本文[A \\] B](https://example.com/page)\n");
  });

  it("allows a URL dragover by advertised types while getData is still protected", async () => {
    const { view, titleCalls } = await mountWithTitles("blog/link-title-dragover.md", () =>
      jsonOk({ title: "Dropped Page" }),
    );

    const event = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: {
        files: [],
        types: ["text/uri-list"],
        // Browsers hide the data during dragover (protected mode).
        getData: () => "",
      },
    });
    await act(async () => {
      view.contentDOM.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(titleCalls).toEqual([]);
  });

  it("inserts a dropped URL at the drop position and links it", async () => {
    const { view, titleCalls } = await mountWithTitles("blog/link-title-drop.md", () =>
      jsonOk({ title: "Dropped Page" }),
    );
    // happy-dom cannot measure coordinates, so stand in for the drop point.
    vi.spyOn(view, "posAtCoords").mockReturnValue(9);

    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: {
        files: [],
        getData: (format: string) =>
          format === "text/uri-list"
            ? "# comment\r\nhttps://example.com/dropped\r\n"
            : format === "text/plain"
              ? "https://example.com/dropped"
              : "",
      },
    });
    Object.defineProperty(event, "clientX", { value: 40 });
    Object.defineProperty(event, "clientY", { value: 10 });
    await act(async () => {
      view.contentDOM.dispatchEvent(event);
    });
    await act(() => wait(30));

    expect(event.defaultPrevented).toBe(true);
    expect(titleCalls).toEqual(["https://example.com/dropped"]);
    expect(view.state.doc.toString()).toBe(
      "# 見出し\n\n本文[Dropped Page](https://example.com/dropped)\n",
    );
  });
});
