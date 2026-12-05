// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { ResponsivePane, usePane } from "@/components/responsive-pane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
const originalMatchMedia = window.matchMedia;
const originalStorage = Object.getOwnPropertyDescriptor(window, "localStorage");

beforeEach(() => {
  localStorage.clear();
  // A desktop-width screen, where panes dock beside the body.
  window.matchMedia = ((query: string) => ({
    matches: true,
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
      children: createElement("input", { "aria-label": "入力欄" }),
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
