import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

// happy-dom has no media-query cascade, so the touch, contrast, and motion
// rules are checked in the CSS source, as in preview-link-arrow-css.test.ts.
const css = readFileSync(new URL("../src/styles/globals.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

describe("coarse-pointer touch targets (ADR-086 Decision 6)", () => {
  it("gives buttons, summaries, selects, and text inputs a 44px minimum height", () => {
    expect(css).toMatch(
      /@media \(pointer: coarse\) \{[\s\S]*?button,\s*summary,\s*select,\s*input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\[type="file"\]\):not\(\[type="hidden"\]\) \{[^}]*min-height: 2\.75rem;/,
    );
  });

  it("leaves checkbox and radio inputs at their native size", () => {
    expect(css).toContain(':not([type="checkbox"])');
    expect(css).toContain(':not([type="radio"])');
  });
});

describe("destructive and secondary text colours (WCAG AA)", () => {
  it("darkens the light destructive red so its text passes on every surface", () => {
    expect(css).toContain("--destructive: oklch(0.52 0.2 27.325);");
    expect(css).toContain("--muted-foreground: oklch(0.5 0 0);");
  });

  it("puts dark text on the dark theme's light destructive red", () => {
    expect(css).toContain("--destructive: oklch(0.704 0.191 22.216);");
    expect(css).toContain("--destructive-foreground: oklch(0.145 0 0);");
  });

  it("darkens the light focus ring past the 3:1 non-text minimum", () => {
    expect(css).toContain("--ring: oklch(0.6 0 0);");
  });
});

describe("reduced motion", () => {
  it("stops transitions and animations for users who prefer reduced motion", () => {
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?animation-duration: 0\.01ms !important;[\s\S]*?transition-duration: 0\.01ms !important;/,
    );
  });
});
