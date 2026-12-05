// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { AtomicCodeMirrorEditor, type AtomicCodeMirrorEditorHandle } from "@atomic-editor/editor";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";

// Real articles may be private drafts and this repository is public, so they are
// only read from a local directory and never copied into fixtures.
const realContentDir = process.env.CMS_EDITOR_POC_CONTENT_DIR;
const fixtureDir = join(import.meta.dirname, "../fixtures/editor-poc");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function listMarkdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

async function mountEditor(source: string) {
  const host = document.createElement("div");
  document.body.append(host);

  const handleRef = { current: null as AtomicCodeMirrorEditorHandle | null };
  const emittedChanges: string[] = [];
  const root = createRoot(host);

  await act(async () => {
    root.render(
      createElement(AtomicCodeMirrorEditor, {
        markdownSource: source,
        editorHandleRef: handleRef,
        onMarkdownChange: (markdown) => emittedChanges.push(markdown),
      }),
    );
  });

  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });

  const handle = handleRef.current;
  const contentDom = handle?.getContentDOM();
  const view = contentDom ? EditorView.findFromDOM(contentDom) : null;
  if (!handle || !view) {
    throw new Error("editor did not mount");
  }

  return { handle, view, emittedChanges };
}

// A plain dispatch would bypass the input handlers (bracket closing, list and
// emphasis helpers) that can rewrite text while typing, so route each character
// through them the way keyboard input does.
function typeText(view: EditorView, text: string) {
  for (const character of text) {
    const { from, to } = view.state.selection.main;
    const insert = () =>
      view.state.update({
        changes: { from, to, insert: character },
        selection: { anchor: from + character.length },
        userEvent: "input.type",
      });

    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((handler) => handler(view, from, to, character, insert));
    if (!handled) {
      view.dispatch(insert());
    }
  }
}

const cases: Array<[name: string, source: string]> = [
  ...listMarkdownFiles(fixtureDir).map((path): [string, string] => [
    relative(fixtureDir, path),
    readFileSync(path, "utf8"),
  ]),
  ...(realContentDir
    ? listMarkdownFiles(realContentDir).map((path): [string, string] => [
        `real:${relative(realContentDir, path)}`,
        readFileSync(path, "utf8"),
      ])
    : []),
];

describe("Atomic Editor preserves the original Markdown", () => {
  it.each(cases)("%s is byte-identical when opened without edits", async (_name, source) => {
    const { handle, emittedChanges } = await mountEditor(source);

    expect(emittedChanges).toEqual([]);
    expect(handle.getMarkdown()).toBe(source);
  });

  it.each(cases)("%s keeps bytes outside an edited range", async (_name, source) => {
    const { handle, view, emittedChanges } = await mountEditor(source);
    const insertAt = Math.floor(source.length / 2);

    await act(async () => {
      view.dispatch({ selection: { anchor: insertAt } });
      typeText(view, "追記 *強調* `code` [リンク](");
    });

    const edited = handle.getMarkdown();
    expect(edited.startsWith(source.slice(0, insertAt))).toBe(true);
    expect(edited.endsWith(source.slice(insertAt))).toBe(true);
    expect(emittedChanges.at(-1)).toBe(edited);
  });
});
