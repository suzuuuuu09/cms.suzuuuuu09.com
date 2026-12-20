/** "system" is only the state before a choice is made; the toggle offers light and dark. */
export type ThemePreference = "system" | "light" | "dark";

export const THEME_STORAGE_KEY = "cms.theme";

/**
 * Also inlined into the page head as source text (see void.config.ts) so the
 * theme is set before the first paint instead of flashing light first. It must
 * therefore stay self-contained: no imports or outer variables.
 */
export function applyTheme(preference: string | null): void {
  const dark =
    preference === "dark" ||
    (preference !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);

  document.documentElement.classList.toggle("dark", dark);
  // Atomic Editor is dark by default and turns light only under data-theme="light".
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  // Hex equivalents of --background: theme-color oklch() support varies by browser.
  let themeColor = document.querySelector('meta[name="theme-color"]');
  if (!themeColor) {
    themeColor = document.createElement("meta");
    themeColor.setAttribute("name", "theme-color");
    document.head.appendChild(themeColor);
  }
  themeColor.setAttribute("content", dark ? "#141414" : "#e9e4d8");
}

export function readThemePreference(): ThemePreference {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return stored === "light" || stored === "dark" ? stored : "system";
  } catch {
    return "system";
  }
}

// ponytail: per-device until CMS settings sync (R-24, Phase 3) can carry it.
export function saveThemePreference(preference: Exclude<ThemePreference, "system">): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Blocked storage only means the choice lasts until the page is reloaded.
  }
}

export const themeHeadScript = `(${applyTheme.toString()})((() => { try { return localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}); } catch { return null; } })());`;
