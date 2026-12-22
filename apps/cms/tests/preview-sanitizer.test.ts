// @vitest-environment happy-dom
import { renderPreviewHtml } from "@suzuuuuu09/portfolio-core/browser";
import { describe, expect, it } from "vite-plus/test";
import { PUBLIC_ASSET_BASE_URL } from "@/lib/editor-image-blocks";

const URL_ATTRIBUTES = ["href", "src", "action", "formaction", "xlink:href", "srcdoc"];

function unsafeUrls(html: string): string[] {
  const template = document.createElement("div");
  template.innerHTML = html;

  return Array.from(template.querySelectorAll("*")).flatMap((element) =>
    URL_ATTRIBUTES.map((name) => element.getAttribute(name) ?? "").filter((value) =>
      // Browsers drop control characters and leading spaces before reading the scheme.
      // oxlint-disable-next-line no-control-regex
      /^(data|javascript|vbscript):/i.test(value.replace(/[\u0000- ]/g, "")),
    ),
  );
}

// The preview puts this HTML into the CMS page, so an article must not be able
// to run script there. The rule lives in a separate package (#129).
describe("preview links with script-capable schemes", () => {
  it.each([
    ["javascript link", "[x](javascript:alert(1))"],
    ["data link", "[x](data:text/html;base64,PHNjcmlwdD4=)"],
    ["vbscript link", "[x](vbscript:msgbox(1))"],
    ["mixed-case scheme", "[x](DaTa:text/html,<b>1</b>)"],
    ["reference link", "[x][a]\n\n[a]: data:text/html,x"],
    ["autolink", "<vbscript:x>"],
    ["raw anchor", '<a href="data:text/html,x">x</a>'],
    ["entity-encoded scheme", '<a href="&#100;ata:text/html,x">x</a>'],
    ["leading space", '<a href=" vbscript:x">x</a>'],
    ["tab inside the scheme", '<a href="vb\tscript:x">x</a>'],
    ["image", "![x](data:image/svg+xml;base64,PHN2Zz4=)"],
    ["iframe", '<iframe src="data:text/html,x"></iframe>'],
    [
      "form button",
      '<form action="data:text/html,x"><button formaction="vbscript:x">b</button></form>',
    ],
    ["SVG link", '<svg><a xlink:href="data:text/html,x">x</a></svg>'],
  ])("removes the URL of a %s", async (_name, markdown) => {
    const { html } = await renderPreviewHtml(markdown, { assetBaseUrl: PUBLIC_ASSET_BASE_URL });

    expect(unsafeUrls(html)).toEqual([]);
  });

  it("keeps an ordinary link, so the checks above see real output", async () => {
    const { html } = await renderPreviewHtml("[ok](https://example.com/)", {
      assetBaseUrl: PUBLIC_ASSET_BASE_URL,
    });

    expect(html).toContain('href="https://example.com/"');
  });

  it("would notice an unsafe URL that got through", () => {
    expect(
      unsafeUrls('<a href=" vb\tscript:x">x</a><iframe src="data:text/html,x"></iframe>'),
    ).toHaveLength(2);
  });
});
