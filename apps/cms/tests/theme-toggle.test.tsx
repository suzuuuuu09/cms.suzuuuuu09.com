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
      expect(document.body.querySelectorAll(':scope > [aria-hidden="true"]').length).toBe(0);
    } finally {
      delete host.startViewTransition;
      document.documentElement.animate = originalAnimate;
    }
  });

  it("maps the circle origin into the snapshot containing block using the probe group", async () => {
    const button = await mountToggle(false);
    const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;
    const originalGetComputedStyle = window.getComputedStyle;
    const originalAnimate = document.documentElement.animate;
    const originalDOMMatrix = globalThis.DOMMatrix;
    const host = document as Document & {
      startViewTransition?: (update: () => void) => unknown;
    };

    let stage: "click" | "ready" = "click";
    let capturedClipPath: string[] | undefined;

    Element.prototype.getBoundingClientRect = function () {
      if (this === button) {
        // Simulates a drawer sliding right between click and snapshot ready.
        const left = stage === "click" ? 49 : 195;
        return {
          x: left,
          y: 12,
          left,
          top: 12,
          right: left + 36,
          bottom: 56,
          width: 36,
          height: 44,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this instanceof HTMLElement && this.style.viewTransitionName) {
        // Simulates 1.5x CSS zoom on the probe's layout-viewport rect.
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: 1.5,
          bottom: 1.5,
          width: 1.5,
          height: 1.5,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalGetBoundingClientRect.call(this);
    };

    window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
      if (pseudo === "::view-transition-group(root)") {
        return { width: "260px", height: "618.667px", transform: "none" } as CSSStyleDeclaration;
      }
      if (pseudo?.startsWith("::view-transition-group(theme-toggle-origin-")) {
        // 56px vertical offset (e.g. mobile top URL bar) in unzoomed SCB units.
        return {
          width: "1px",
          height: "1px",
          transform: "matrix(1, 0, 0, 1, 0, 56)",
        } as CSSStyleDeclaration;
      }
      return originalGetComputedStyle.call(window, element, pseudo);
    }) as typeof window.getComputedStyle;

    globalThis.DOMMatrix = class {
      e: number;
      f: number;
      constructor(init?: string) {
        const match = init?.match(/matrix\(([^)]+)\)/);
        const parts = match ? match[1].split(",").map((part) => Number(part.trim())) : [];
        this.e = parts[4] ?? 0;
        this.f = parts[5] ?? 0;
      }
    } as unknown as typeof DOMMatrix;

    document.documentElement.animate = ((keyframes: Keyframe[] | PropertyIndexedKeyframes) => {
      if (!Array.isArray(keyframes) && Array.isArray(keyframes.clipPath)) {
        capturedClipPath = keyframes.clipPath as string[];
      }
      return { finished: Promise.resolve() };
    }) as unknown as typeof document.documentElement.animate;

    let resolveReady!: () => void;
    let resolveFinished!: () => void;
    host.startViewTransition = (update: () => void) => {
      update();
      return {
        ready: new Promise<void>((resolve) => {
          resolveReady = resolve;
        }),
        finished: new Promise<void>((resolve) => {
          resolveFinished = resolve;
        }),
      };
    };

    try {
      await act(async () => button.click());
      stage = "ready";
      await act(async () => {
        resolveReady();
        await Promise.resolve();
        await Promise.resolve();
      });

      const expectedX = (195 + 18) * (1 / 1.5);
      const expectedY = 56 + (12 + 22) * (1 / 1.5);
      const expectedRadius = Math.hypot(
        Math.max(expectedX, 260 - expectedX),
        Math.max(expectedY, 618.667 - expectedY),
      );
      expect(capturedClipPath).toEqual([
        `circle(0px at ${expectedX}px ${expectedY}px)`,
        `circle(${expectedRadius}px at ${expectedX}px ${expectedY}px)`,
      ]);

      await act(async () => {
        resolveFinished();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.documentElement.dataset.themeTransition).toBeUndefined();
      expect(document.body.querySelectorAll(':scope > [aria-hidden="true"]').length).toBe(0);
    } finally {
      delete host.startViewTransition;
      Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
      window.getComputedStyle = originalGetComputedStyle;
      document.documentElement.animate = originalAnimate;
      globalThis.DOMMatrix = originalDOMMatrix;
    }
  });

  it("cleans up the probe and attribute and applies the theme when startViewTransition throws", async () => {
    const button = await mountToggle(false);
    const host = document as Document & {
      startViewTransition?: (update: () => void) => unknown;
    };
    host.startViewTransition = () => {
      throw new Error("blocked");
    };

    try {
      await act(async () => button.click());
      expect(isDark()).toBe(true);
      expect(document.documentElement.dataset.themeTransition).toBeUndefined();
      expect(document.body.querySelectorAll(':scope > [aria-hidden="true"]').length).toBe(0);
    } finally {
      delete host.startViewTransition;
    }
  });
});
