// @vitest-environment happy-dom
import { act, createElement, Fragment, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { ResponsivePane, usePane } from "@/components/responsive-pane";
import { useQuietChrome } from "@/lib/use-quiet-chrome";

// ADR-100: the 記事情報 pane starts closed until the user opens it, and the
// page chrome steps back while the article is typed into.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
const originalMatchMedia = window.matchMedia;
let finePointer = true;

beforeEach(() => {
  localStorage.clear();
  finePointer = true;
  window.matchMedia = ((query: string) => ({
    // Wide screen, and a mouse unless a test says otherwise.
    matches: query.includes("pointer: fine") ? finePointer : true,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  window.matchMedia = originalMatchMedia;
});

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(element));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

function Pane({ defaultOpen }: { defaultOpen?: boolean }) {
  const pane = usePane("test.quiet.pane", defaultOpen === undefined ? {} : { defaultOpen });
  return createElement(
    Fragment,
    null,
    createElement("button", { type: "button", onClick: pane.toggle }, "toggle"),
    createElement(ResponsivePane, {
      pane,
      side: "bottom",
      label: "記事情報",
      className: "",
      children: createElement("p", null, "中身"),
    }),
  );
}

const paneShown = (host: HTMLElement) =>
  host.querySelector<HTMLElement>('aside[aria-label="記事情報"]')?.hidden === false;

describe("usePane default state (ADR-100)", () => {
  it("starts closed on a desktop the user never toggled when defaultOpen is false", () => {
    expect(paneShown(mount(createElement(Pane, { defaultOpen: false })))).toBe(false);
  });

  it("still starts open by default for other panes", () => {
    expect(paneShown(mount(createElement(Pane)))).toBe(true);
  });

  it("remembers an explicit open over the closed default", () => {
    localStorage.setItem("test.quiet.pane", "open");
    expect(paneShown(mount(createElement(Pane, { defaultOpen: false })))).toBe(true);
  });
});

function QuietPage() {
  const rootRef = useRef<HTMLDivElement>(null);
  useQuietChrome(rootRef);
  return createElement(
    "div",
    { ref: rootRef },
    createElement("header", { className: "quiet-chrome" }, createElement("button", null, "menu")),
    createElement(
      "div",
      { className: "article-scroll" },
      createElement("textarea", { "aria-label": "本文" }),
    ),
  );
}

function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
}

function movePointer(x: number, y: number) {
  document.dispatchEvent(new PointerEvent("pointermove", { clientX: x, clientY: y }));
}

describe("useQuietChrome (ADR-100)", () => {
  it("marks the page while typing in the article and clears it on a real pointer move", () => {
    const host = mount(createElement(QuietPage));
    const root = host.firstElementChild as HTMLElement;
    const body = host.querySelector("textarea") as HTMLTextAreaElement;

    press(body, "あ", { isComposing: true });
    expect(root.hasAttribute("data-quiet-typing")).toBe(true);

    // The first move only records where the pointer is; a twitch stays quiet.
    movePointer(100, 100);
    movePointer(102, 101);
    expect(root.hasAttribute("data-quiet-typing")).toBe(true);
    movePointer(130, 100);
    expect(root.hasAttribute("data-quiet-typing")).toBe(false);
  });

  it("counts Backspace and Delete as typing", () => {
    const host = mount(createElement(QuietPage));
    const root = host.firstElementChild as HTMLElement;
    const body = host.querySelector("textarea") as HTMLTextAreaElement;

    for (const key of ["Backspace", "Delete"]) {
      root.removeAttribute("data-quiet-typing");
      press(body, key);
      expect(root.hasAttribute("data-quiet-typing")).toBe(true);
    }
  });

  it("ignores shortcuts and keys outside the article, and wakes on focus outside it", () => {
    const host = mount(createElement(QuietPage));
    const root = host.firstElementChild as HTMLElement;
    const body = host.querySelector("textarea") as HTMLTextAreaElement;
    const menu = host.querySelector("button") as HTMLButtonElement;

    press(body, "s", { ctrlKey: true });
    press(menu, "a");
    expect(root.hasAttribute("data-quiet-typing")).toBe(false);

    press(body, "a");
    expect(root.hasAttribute("data-quiet-typing")).toBe(true);
    menu.focus();
    expect(root.hasAttribute("data-quiet-typing")).toBe(false);
  });

  it("does nothing on a touch screen, where nothing could bring the chrome back", () => {
    finePointer = false;
    const host = mount(createElement(QuietPage));
    const root = host.firstElementChild as HTMLElement;

    press(host.querySelector("textarea") as HTMLTextAreaElement, "a");
    expect(root.hasAttribute("data-quiet-typing")).toBe(false);
  });
});
