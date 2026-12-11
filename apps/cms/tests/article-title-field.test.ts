// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ArticleTitleField } from "@/components/article-title-field";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

// Mirrors how the editor owns the YAML: the field only reports new text.
function renderTitleField(initialRaw: string, onEnter = vi.fn()) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const state = { raw: initialRaw };

  const render = () =>
    root.render(
      createElement(ArticleTitleField, {
        frontmatterRaw: state.raw,
        readOnly: false,
        onChange: (raw: string) => {
          state.raw = raw;
          render();
        },
        onEnter,
      }),
    );
  act(render);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });

  return { host, state, onEnter };
}

function titleBox(host: HTMLElement) {
  const element = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="タイトル"]');

  if (!element) {
    throw new Error("no title field");
  }

  return element;
}

function typeInto(element: HTMLTextAreaElement, value: string) {
  act(() => {
    const proto = Object.getPrototypeOf(element) as object;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("article title field", () => {
  it("shows the existing title from the frontmatter", () => {
    const { host } = renderTitleField("title: 既存\nslug: s\n");

    expect(titleBox(host).value).toBe("既存");
  });

  it("rewrites only the title line and keeps the other lines", () => {
    const raw = "title: 既存\nslug: s\ntags:\n  - cms\nmystery: 1\n";
    const { host, state } = renderTitleField(raw);

    typeInto(titleBox(host), "新しい");

    expect(state.raw).toBe("title: 新しい\nslug: s\ntags:\n  - cms\nmystery: 1\n");
  });

  it("adds a title line when the frontmatter has none", () => {
    const { host, state } = renderTitleField("slug: s\n");

    typeInto(titleBox(host), "足した題名");

    expect(state.raw).toBe("slug: s\ntitle: 足した題名\n");
  });

  it("turns line breaks in the value into spaces", () => {
    const { host, state } = renderTitleField("title: a\n");

    typeInto(titleBox(host), "行1\n行2\r\n行3");

    expect(state.raw).toBe("title: 行1 行2 行3\n");
  });

  it("calls onEnter on Enter instead of inserting a line break", () => {
    const onEnter = vi.fn();
    const { host, state } = renderTitleField("title: a\n", onEnter);
    const box = titleBox(host);

    act(() => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(onEnter).toHaveBeenCalledTimes(1);
    expect(state.raw).toBe("title: a\n");
    expect(box.value).not.toContain("\n");
  });

  it("disables the field when the frontmatter does not parse", () => {
    const { host } = renderTitleField("title: a\nbad: key: value\n");

    expect(titleBox(host).disabled).toBe(true);
  });
});
