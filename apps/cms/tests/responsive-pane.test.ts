// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { ResponsivePane, usePane } from "@/components/responsive-pane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
const originalMatchMedia = window.matchMedia;
const originalStorage = Object.getOwnPropertyDescriptor(window, "localStorage");

let screenIsWide = true;

beforeEach(() => {
  localStorage.clear();
  screenIsWide = true;
  window.matchMedia = ((query: string) => ({
    matches: screenIsWide,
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
  if (originalStorage) {
    Object.defineProperty(window, "localStorage", originalStorage);
  }
});

function PaneWithToggle() {
  const pane = usePane("test.pane");
  return createElement(
    Fragment,
    null,
    createElement("button", { type: "button", onClick: pane.toggle }, "toggle"),
    createElement(ResponsivePane, {
      pane,
      side: "left",
      label: "ペイン",
      className: "",
      children: createElement(
        Fragment,
        null,
        createElement("input", { "aria-label": "入力欄" }),
        // Stands in for the create dialog that lives inside the nav drawer.
        createElement("dialog", { "aria-label": "入れ子" }),
      ),
    }),
  );
}

function renderPage() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(createElement(PaneWithToggle)));

  const unmount = () => {
    act(() => root.unmount());
    host.remove();
  };
  cleanups.push(unmount);

  return {
    paneShown: () =>
      host.querySelector<HTMLElement>('aside[aria-label="ペイン"]')?.hidden === false,
    typeInPane: (text: string) => {
      const input = host.querySelector("input");
      if (input) {
        input.value = text;
      }
    },
    textInPane: () => host.querySelector("input")?.value,
    overlay: () => host.querySelector<HTMLDialogElement>('dialog[aria-label="ペイン"]'),
    nested: () => host.querySelector<HTMLDialogElement>('dialog[aria-label="入れ子"]'),
    toggle: () => act(() => host.querySelector("button")?.click()),
    unmount,
  };
}

describe("desktop pane", () => {
  it("starts open on a device that never chose", () => {
    expect(renderPage().paneShown()).toBe(true);
  });

  it("stays closed after reopening the page once the user closed it", () => {
    const first = renderPage();
    first.toggle();
    expect(first.paneShown()).toBe(false);
    first.unmount();

    expect(renderPage().paneShown()).toBe(false);
  });

  it("keeps what was typed in the pane across collapsing and reopening it", () => {
    const page = renderPage();
    page.typeInPane("入力途中");

    page.toggle();
    page.toggle();

    expect(page.paneShown()).toBe(true);
    expect(page.textInPane()).toBe("入力途中");
  });

  it("starts open and can still be toggled when site storage is blocked", () => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });

    const page = renderPage();
    expect(page.paneShown()).toBe(true);

    page.toggle();
    expect(page.paneShown()).toBe(false);
  });
});

describe("narrow-screen overlay", () => {
  beforeEach(() => {
    screenIsWide = false;
  });

  it("starts closed even when the desktop pane was left open", () => {
    expect(renderPage().overlay()?.open).toBe(false);
  });

  it("opens as a modal dialog from the toggle", () => {
    const page = renderPage();
    page.toggle();

    expect(page.overlay()?.open).toBe(true);
  });

  it("closes when the backdrop is tapped", () => {
    const page = renderPage();
    page.toggle();

    act(() => page.overlay()?.click());
    expect(page.overlay()?.open).toBe(false);
  });

  it("opens again on the next toggle after the browser closed it (Esc)", () => {
    const page = renderPage();
    page.toggle();

    act(() => page.overlay()?.close());
    page.toggle();

    expect(page.overlay()?.open).toBe(true);
  });

  it("stays open when a dialog inside it closes", () => {
    const page = renderPage();
    page.toggle();

    act(() => page.nested()?.showModal());
    act(() => page.nested()?.close());

    expect(page.overlay()?.open).toBe(true);
  });
});

describe("overlay focus", () => {
  beforeEach(() => {
    screenIsWide = false;
  });

  function renderFocusPage() {
    let setOpenFromOutside: ((next: boolean) => void) | null = null;
    function PaneWithFocus() {
      const pane = usePane("test.focuspane");
      setOpenFromOutside = (next) => pane.setOpen(next);
      return createElement(
        Fragment,
        null,
        createElement("button", { type: "button", onClick: pane.toggle }, "開くボタン"),
        createElement(ResponsivePane, {
          pane,
          side: "left",
          label: "フォーカス",
          className: "",
          initialFocusSelector: 'input[type="search"]',
          children: createElement(
            Fragment,
            null,
            createElement("button", { type: "button" }, "新規作成の代わり"),
            createElement("input", { type: "search", "aria-label": "検索" }),
            createElement(
              "button",
              { type: "button", onClick: () => pane.setOpen(false) },
              "閉じるボタン",
            ),
          ),
        }),
      );
    }

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() => root.render(createElement(PaneWithFocus)));
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    const button = (text: string) =>
      Array.from(host.querySelectorAll("button")).find((b) => b.textContent === text);
    return { host, button, openProgrammatically: () => act(() => setOpenFromOutside?.(true)) };
  }

  it("puts the first focus on the requested element, not the first button", () => {
    const { host, button } = renderFocusPage();
    const opener = button("開くボタン");
    act(() => opener?.focus());
    act(() => opener?.click());

    expect(document.activeElement).toBe(host.querySelector('input[type="search"]'));
  });

  it("returns focus to document.activeElement when opened programmatically without an opener element", () => {
    const { button, openProgrammatically } = renderFocusPage();
    const opener = button("開くボタン");
    act(() => opener?.focus());
    openProgrammatically();
    act(() => button("閉じるボタン")?.click());

    expect(document.activeElement).toBe(opener);
  });

  it("returns focus to the tapped button even when the tap never focused it (iOS Safari)", () => {
    const { button } = renderFocusPage();
    const opener = button("開くボタン");
    // No focus() before the click: a tap on iOS Safari leaves
    // document.activeElement on the body, so reading it at showModal time
    // would lose the opener. The toggle's click records it instead.
    act(() => opener?.click());
    act(() => button("閉じるボタン")?.click());

    expect(document.activeElement).toBe(opener);
  });
});
