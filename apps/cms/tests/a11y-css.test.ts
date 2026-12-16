import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

// happy-dom has no media-query cascade, so the touch, contrast, and motion
// rules are checked in the CSS source, as in preview-link-arrow-css.test.ts.
const css = readFileSync(new URL("../src/styles/globals.css", import.meta.url), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

function blockOf(selectorPattern: RegExp): string {
  const match = selectorPattern.exec(css);
  if (!match) {
    throw new Error(`selector not found: ${selectorPattern}`);
  }
  const open = css.indexOf("{", match.index);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    if (css[index] === "}") depth -= 1;
    if (depth === 0) {
      return css.slice(open + 1, index);
    }
  }
  throw new Error(`unterminated block: ${selectorPattern}`);
}

function oklchVar(block: string, name: string): [number, number, number] {
  const match = new RegExp(`--${name}:\\s*oklch\\(\\s*([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)`).exec(
    block,
  );
  if (!match) {
    throw new Error(`--${name} is not a plain oklch() in this block`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

// oklch -> OKLab -> linear sRGB -> gamma-encoded sRGB, then back to linear
// for the WCAG relative luminance. Out-of-gamut channels clamp to 0..1.
function relativeLuminance([l, c, hue]: [number, number, number]): number {
  const radians = (hue * Math.PI) / 180;
  const a = c * Math.cos(radians);
  const b = c * Math.sin(radians);
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;
  const linear = [
    4.0767416621 * l_ ** 3 - 3.3077115913 * m_ ** 3 + 0.2309699292 * s_ ** 3,
    -1.2684380046 * l_ ** 3 + 2.6097574011 * m_ ** 3 - 0.3413193965 * s_ ** 3,
    -0.0041960863 * l_ ** 3 - 0.7034186147 * m_ ** 3 + 1.707614701 * s_ ** 3,
  ].map((channel) => {
    const clamped = clamp01(channel);
    return clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  });
  const [r = 0, g = 0, blue = 0] = linear.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * blue;
}

function contrastRatio(
  foreground: [number, number, number],
  background: [number, number, number],
): number {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  const [lighter, darker] = first >= second ? [first, second] : [second, first];
  return (lighter + 0.05) / (darker + 0.05);
}

const THEMES = [
  { label: ":root", block: blockOf(/:root\s*\{/) },
  { label: ".dark", block: blockOf(/\.dark\s*\{/) },
];

const TEXT_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["foreground", "background"],
  ["foreground", "card"],
  ["muted-foreground", "background"],
  ["muted-foreground", "muted"],
  ["primary-foreground", "primary"],
  ["accent-foreground", "accent"],
  ["destructive", "background"],
  ["destructive-foreground", "destructive"],
  // Indigo is also text: the chosen type tab and links in the editor body.
  ["primary", "background"],
  // The open article's row: its meta line sits on the accent tint.
  ["muted-foreground", "accent"],
];

const NON_TEXT_PAIRS: ReadonlyArray<readonly [string, string]> = [
  // Status dots and focus rings sit on the card-coloured badge and inputs,
  // and the unsynced dot on the secondary badge, not only on the page.
  ["ring", "background"],
  ["ring", "card"],
  ["success", "card"],
  ["warning", "card"],
  ["warning", "secondary"],
  ["primary", "card"],
  ["destructive", "card"],
];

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

// ADR-088 Decision 3: the values themselves are free to change, so the test
// computes the WCAG ratios from whatever globals.css declares instead of
// pinning exact oklch() strings.
describe("text and non-text contrast (WCAG AA)", () => {
  for (const { label, block } of THEMES) {
    for (const [foreground, background] of TEXT_PAIRS) {
      it(`${label}: ${foreground} on ${background} reaches 4.5:1`, () => {
        const ratio = contrastRatio(oklchVar(block, foreground), oklchVar(block, background));
        expect(ratio).toBeGreaterThanOrEqual(4.5);
      });
    }
    for (const [foreground, background] of NON_TEXT_PAIRS) {
      it(`${label}: ${foreground} on ${background} reaches 3:1`, () => {
        const ratio = contrastRatio(oklchVar(block, foreground), oklchVar(block, background));
        expect(ratio).toBeGreaterThanOrEqual(3);
      });
    }
  }
});

// ADR-090 Decision 6: editor links are underlined indigo text; the
// package's external-link arrow is removed from the editor body.
describe("editor body links (ADR-090 Decision 6)", () => {
  it("underlines editor links and drops the external-link arrow", () => {
    expect(blockOf(/\.cm-atomic-link\s*\{/)).toMatch(/text-decoration:\s*underline;/);
    expect(blockOf(/\.cm-atomic-link::after\s*\{/)).toMatch(/content:\s*none;/);
  });
});

describe("pointer cursor on controls", () => {
  it("shows the hand on enabled buttons and menu toggles", () => {
    expect(blockOf(/button:not\(:disabled\),\s*summary,\s*\[role="button"\]\s*\{/)).toMatch(
      /cursor:\s*pointer;/,
    );
  });
});

describe("H2 rule (ADR-100 Decision 8)", () => {
  it("draws a full-width line in both the editor and the preview", () => {
    expect(blockOf(/\.cm-line\.cm-atomic-h2,\s*\.markdown-content h2\s*\{/)).toMatch(
      /border-bottom:\s*1px solid/,
    );
  });
});

describe("phone touch feel (ADR-099)", () => {
  it("suppresses the grey tap flash on html", () => {
    expect(blockOf(/html\s*\{/)).toMatch(/-webkit-tap-highlight-color:\s*transparent;/);
  });

  it("stops overscroll chaining on html and body", () => {
    expect(blockOf(/html,\s*body\s*\{/)).toMatch(/overscroll-behavior:\s*none;/);
  });

  it("removes the tap delay and long-press selection on controls", () => {
    expect(blockOf(/button,\s*a,\s*summary,\s*select,\s*label,\s*\[role="button"\]\s*\{/)).toMatch(
      /touch-action:\s*manipulation;/,
    );
    expect(blockOf(/button,\s*summary,\s*\[role="button"\]\s*\{/)).toMatch(/user-select:\s*none;/);
  });

  it("leaves body text selectable", () => {
    expect(blockOf(/body\s*\{/)).not.toMatch(/user-select/);
  });
});

describe("reduced motion", () => {
  it("stops transitions and animations for users who prefer reduced motion", () => {
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?animation-duration: 0\.01ms !important;[\s\S]*?transition-duration: 0\.01ms !important;/,
    );
  });
});
