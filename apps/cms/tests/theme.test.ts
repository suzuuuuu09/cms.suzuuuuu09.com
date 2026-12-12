// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vite-plus/test";
import { THEME_STORAGE_KEY, themeHeadScript } from "@/lib/theme";

afterEach(() => {
  localStorage.clear();
  document.documentElement.className = "";
  delete document.documentElement.dataset.theme;
  document.querySelector('meta[name="theme-color"]')?.remove();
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

  it("sets theme-color to the dark background after a dark choice", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");

    runHeadScript();

    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe(
      "#111419",
    );
  });

  it("sets theme-color to the light background after a light choice", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "light");

    runHeadScript();

    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe(
      "#f7f9fb",
    );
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
