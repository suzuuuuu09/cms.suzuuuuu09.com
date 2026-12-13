// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { FrontmatterPanel } from "@/components/frontmatter-panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

// Mirrors how the editor owns the YAML: the panel only reports new text.
function renderPanel(
  initialRaw: string,
  remoteRaw = initialRaw,
  tagSuggestions: string[] = [],
  isPublishedOnMain = false,
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const state = { raw: initialRaw };

  const render = () =>
    root.render(
      createElement(FrontmatterPanel, {
        articleType: "blog",
        frontmatterRaw: state.raw,
        remoteFrontmatterRaw: remoteRaw,
        isPublishedOnMain,
        tagSuggestions,
        onChange: (raw: string) => {
          state.raw = raw;
          render();
        },
      }),
    );
  act(render);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });

  return { host, state };
}

function input(host: HTMLElement, label: string) {
  const element = Array.from(host.querySelectorAll("label")).find((l) =>
    l.textContent?.trim().startsWith(label),
  )?.control;
  if (
    !(
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    )
  ) {
    throw new Error(`no field labelled ${label}`);
  }
  return element;
}

function typeInto(
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
) {
  act(() => {
    const proto = Object.getPrototypeOf(element) as object;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
    );
  });
}

function yamlBox(host: HTMLElement) {
  return host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Frontmatter（YAML）"]');
}

function click(host: HTMLElement, name: string) {
  const button = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === name);
  if (!button) {
    throw new Error(`no button ${name}`);
  }
  act(() => button.click());
}

describe("frontmatter panel", () => {
  it("rewrites only the edited line of the YAML when a form field changes", () => {
    const raw = "# コメント\ntitle: 旧\nslug: s\nmystery: 1\n";
    const { host, state } = renderPanel(raw);

    typeInto(input(host, "タイトル"), "新");

    expect(state.raw).toBe("# コメント\ntitle: 新\nslug: s\nmystery: 1\n");
  });

  it("lists fields it has no input for as plain text", () => {
    const { host } = renderPanel("title: a\nmystery: 42\n");

    expect(host.textContent).toContain("mystery");
    expect(host.textContent).toContain("42");
    expect(() => input(host, "mystery")).toThrow();
  });

  it("saves list items while they are being typed, not only on leaving the field", () => {
    const { host, state } = renderPanel("title: a\ntags:\n");

    typeInto(input(host, "タグ"), "cms\n");

    expect(state.raw).toBe("title: a\ntags:\n  - cms\n");
    expect(input(host, "タグ").value).toBe("cms\n");
  });

  it("names the field of a contradiction", () => {
    const { host } = renderPanel("category: diary\n");

    expect(host.querySelector('[role="alert"]')?.textContent).toContain("category");
  });

  it("does not offer slug editing once the article has been published", () => {
    const { host } = renderPanel("slug: live\npublishedOnce: true\n");

    expect((input(host, "slug") as HTMLInputElement).readOnly).toBe(true);
  });

  it("does not offer slug editing for an article published without publishedOnce", () => {
    const { host } = renderPanel("slug: live\n", undefined, [], true);

    expect((input(host, "slug") as HTMLInputElement).readOnly).toBe(true);
  });

  it("explains why a locked slug cannot be changed (ADR-065)", () => {
    const { host } = renderPanel("slug: live\npublishedOnce: true\n");
    const slugInput = input(host, "slug") as HTMLInputElement;

    expect(host.textContent).toContain("公開されたことがある記事のため、変更できません");
    expect(host.textContent).toContain("公開URLへの参照が切れます");
    const describedBy = slugInput.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toContain("変更できません");
  });

  it("moves focus to the field an issue names when the issue is activated", () => {
    const { host } = renderPanel("title: a\ncategory: diary\n");
    const issueButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("category"),
    );
    expect(issueButton).toBeDefined();

    act(() => issueButton?.click());

    expect(document.activeElement).toBe(input(host, "カテゴリー"));
  });

  it("marks only the selected edit mode with the accent segment (ADR-089)", () => {
    const { host } = renderPanel("title: a\n");
    const modeButton = (name: string) =>
      Array.from(host.querySelectorAll("button")).find((b) => b.textContent === name);

    expect(modeButton("フォーム")?.className).toContain("bg-accent");
    expect(modeButton("YAML")?.className).not.toContain("bg-accent");

    click(host, "YAML");

    expect(modeButton("YAML")?.className).toContain("bg-accent");
    expect(modeButton("フォーム")?.className).not.toContain("bg-accent");
  });

  it("uses 16px text in its fields so phone browsers do not zoom on focus", () => {
    const { host } = renderPanel("title: a\n");

    expect((input(host, "タイトル") as HTMLInputElement).className).toContain("text-base");
  });

  it("shows the description in a multi-line field", () => {
    const { host } = renderPanel("title: a\ndescription: short\n");

    expect(input(host, "説明")).toBeInstanceOf(HTMLTextAreaElement);
  });

  it("replaces a line break typed into the description with a space", () => {
    const { host } = renderPanel("title: a\ndescription: old\n");

    typeInto(input(host, "説明"), "first line\nsecond line");

    expect(input(host, "説明").value).toBe("first line second line");
  });

  it("edits the YAML directly and stays there while it does not parse", () => {
    const { host, state } = renderPanel("title: a\n");

    click(host, "YAML");
    typeInto(yamlBox(host) as HTMLTextAreaElement, "title: a\nbad: key: value\n");
    click(host, "フォーム");

    expect(state.raw).toBe("title: a\nbad: key: value\n");
    expect(yamlBox(host)).not.toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("line 2");
  });

  it("keeps the YAML view open while the user fixes the text", () => {
    const { host } = renderPanel("title: a\nbad: key: value\n");
    click(host, "フォーム");

    typeInto(yamlBox(host) as HTMLTextAreaElement, "title: a\n");

    expect(yamlBox(host)).not.toBeNull();
  });
});

describe("tag suggestions", () => {
  const used = ["astro", "astro-db", "cms"];

  it("offers tags used elsewhere and adds a picked one after the existing ones", () => {
    const raw = "title: a\ntags:\n  - astro\n";
    const { host, state } = renderPanel(raw, raw, used);

    click(host, "cms");

    expect(state.raw).toBe("title: a\ntags:\n  - astro\n  - cms\n");
  });

  it("does not offer tags the article already has", () => {
    const raw = "title: a\ntags:\n  - cms\n";
    const { host } = renderPanel(raw, raw, used);

    const offered = Array.from(
      host.querySelectorAll('[aria-label="候補"] button'),
      (button) => button.textContent,
    );
    expect(offered).toEqual(["astro", "astro-db"]);
  });

  it("narrows by the line being typed and completes it", () => {
    const { host, state } = renderPanel("title: a\ntags:\n", "title: a\ntags:\n", used);

    typeInto(input(host, "タグ"), "db");
    click(host, "astro-db");

    expect(state.raw).toBe("title: a\ntags:\n  - astro-db\n");
  });
  it("completes the item under the caret, not the last one", () => {
    const { host, state } = renderPanel("title: a\ntags:\n", "title: a\ntags:\n", used);
    const box = input(host, "タグ") as HTMLTextAreaElement;

    typeInto(box, "as\ncms");
    // Moving the caret up a line, as an arrow key would.
    act(() => {
      box.focus();
      box.setSelectionRange(1, 1);
      box.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowUp", bubbles: true }));
    });
    click(host, "astro");

    expect(state.raw).toBe("title: a\ntags:\n  - astro\n  - cms\n");
  });
});
