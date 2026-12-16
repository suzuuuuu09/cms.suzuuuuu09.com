// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { ThemeToggle } from "@/components/theme-toggle";
import { THEME_STORAGE_KEY } from "@/lib/theme";

const originalMatchMedia = window.matchMedia;
let cleanup = () => {};

afterEach(() => {
  act(() => cleanup());
  window.matchMedia = originalMatchMedia;
  localStorage.clear();
  document.documentElement.className = "";
});

async function mountToggle(deviceDark: boolean) {
  window.matchMedia = ((query: string) => ({
    ...originalMatchMedia(query),
    matches: deviceDark,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup = () => {
    root.unmount();
    host.remove();
  };
  await act(async () => root.render(createElement(ThemeToggle)));
  return host.querySelector("button")!;
}

const isDark = () => document.documentElement.classList.contains("dark");

describe("theme toggle", () => {
  it("starts from the device theme and switches only between light and dark", async () => {
    const button = await mountToggle(true);
    expect(isDark()).toBe(true);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();

    await act(async () => button.click());
    expect(isDark()).toBe(false);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");

    await act(async () => button.click());
    expect(isDark()).toBe(true);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });

  it("switches instantly under reduced motion instead of starting a view transition", async () => {
    const button = await mountToggle(false);
    let transitions = 0;
    const host = document as Document & {
      startViewTransition?: (update: () => void) => unknown;
    };
    host.startViewTransition = (update: () => void) => {
      transitions += 1;
      update();
      return { ready: Promise.resolve(), finished: Promise.resolve() };
    };
    window.matchMedia = ((query: string) => ({
      ...originalMatchMedia(query),
      matches: query.includes("prefers-reduced-motion"),
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;

    try {
      await act(async () => button.click());
      expect(transitions).toBe(0);
      expect(isDark()).toBe(true);
      expect(document.documentElement.dataset.themeTransition).toBeUndefined();
    } finally {
      delete host.startViewTransition;
    }
  });

  it("runs the switch inside a view transition when one is available and clears its attribute", async () => {
    const button = await mountToggle(false);
    const host = document as Document & {
      startViewTransition?: (update: () => void) => unknown;
    };
    host.startViewTransition = (update: () => void) => {
      update();
      return { ready: Promise.resolve(), finished: Promise.resolve() };
    };
    // happy-dom has no animation timeline to finish the reveal on.
    const originalAnimate = document.documentElement.animate;
    document.documentElement.animate = (() => ({
      finished: Promise.resolve(),
    })) as unknown as typeof document.documentElement.animate;

    try {
      await act(async () => button.click());
      // The update ran synchronously inside the transition callback.
      expect(isDark()).toBe(true);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.documentElement.dataset.themeTransition).toBeUndefined();
    } finally {
      delete host.startViewTransition;
      document.documentElement.animate = originalAnimate;
    }
  });
});
