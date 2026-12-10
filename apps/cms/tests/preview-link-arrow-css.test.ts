import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

// happy-dom has no cascade layers, so the preview overrides are checked in the CSS source.
const css = readFileSync(new URL("../src/styles/globals.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

function braceDepthBefore(index: number): number {
  let depth = 0;

  for (const char of css.slice(0, index)) {
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
    }
  }

  return depth;
}

describe("preview external-link arrow overrides", () => {
  it("asks for the text arrow (U+2197 with U+FE0E) instead of a color emoji", () => {
    expect(css).toMatch(
      /\.markdown-content a\.external-link::after \{[^}]*content: "\\2197\\FE0E";/,
    );
  });

  it("hides the arrow inside link cards", () => {
    expect(css).toMatch(
      /\.markdown-content \.link-card a\.external-link::after \{[^}]*content: none;/,
    );
  });

  it.each([
    ".markdown-content a.external-link::after",
    ".markdown-content .link-card a.external-link::after",
  ])("leaves %s unlayered, outside any block", (selector) => {
    const index = css.indexOf(selector);

    expect(index).toBeGreaterThanOrEqual(0);
    expect(braceDepthBefore(index)).toBe(0);
  });
});
