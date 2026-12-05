// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vite-plus/test";
import { THEME_STORAGE_KEY, themeHeadScript } from "@/lib/theme";

afterEach(() => {
  localStorage.clear();
  document.documentElement.className = "";
  delete document.documentElement.dataset.theme;
});

function runHeadScript() {
  // Runs as the page head runs it: as source text, without this module's scope.
  new Function(themeHeadScript)();
}

describe("theme before the first paint", () => {
  it("applies a stored dark choice to the page and the editor", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");

    runHeadScript();

    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("applies a stored light choice even when the device prefers dark", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      ...original(query),
      matches: true,
    })) as typeof window.matchMedia;

    try {
      runHeadScript();
    } finally {
      window.matchMedia = original;
    }

    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("follows the device when nothing is stored", () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      ...original(query),
      matches: true,
    })) as typeof window.matchMedia;

    try {
      runHeadScript();
    } finally {
      window.matchMedia = original;
    }

    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });
});
