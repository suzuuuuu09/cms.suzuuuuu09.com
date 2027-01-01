// @vitest-environment happy-dom
import type { ArticleType } from "@cms/api-contract/schemas";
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

function renderPanel(
  initialRaw: string,
  remoteRaw = initialRaw,
  tagSuggestions: string[] = [],
  isPublishedOnMain = false,
  page: { articleId: string; articleType: ArticleType } = {
    articleId: "blog/a.md",
    articleType: "blog",
  },
) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const state = { raw: initialRaw };

  const render = () =>
    root.render(
      createElement(FrontmatterPanel, {
        ...page,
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

  const replaceFromOutside = (raw: string) => {
    state.raw = raw;
    act(render);
  };

  return { host, state, replaceFromOutside };
}

function input(host: HTMLElement, label: string) {
  const element = Array.from(host.querySelectorAll("label")).find((l) =>
    l.textContent?.trim().startsWith(label),
  )?.control;
  if (!(
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement
  )) {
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

  it("does not offer slug editing for an article published without publishedOnce", () => {
    const { host } = renderPanel("slug: live\n", undefined, [], true);

    expect((input(host, "slug") as HTMLInputElement).readOnly).toBe(true);
  });

  it("locks slug editing and explains why once the article has been published (ADR-065)", () => {
    const { host } = renderPanel("slug: live\npublishedOnce: true\n");
    const slugInput = input(host, "slug") as HTMLInputElement;

    expect(slugInput.readOnly).toBe(true);
    expect(host.textContent).toContain("公開されたことがある記事のため、変更できません");
    expect(host.textContent).toContain("公開URLへの参照が切れます");
    const describedBy = slugInput.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toContain("変更できません");
  });

  it("names the field of a contradiction and moves focus to it when activated", () => {
    const { host } = renderPanel("title: a\ncategory: diary\n");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("category");
    const issueButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("category"),
    );
    expect(issueButton).toBeDefined();

    act(() => issueButton?.click());

    expect(document.activeElement).toBe(input(host, "カテゴリー"));
  });

  it("marks only the selected edit mode with the raised segment (ADR-089)", () => {
    const { host } = renderPanel("title: a\n");
    const modeButton = (name: string) =>
      Array.from(host.querySelectorAll("button")).find((b) => b.textContent === name);

    expect(modeButton("フォーム")?.className).toContain("bg-card");
    expect(modeButton("YAML")?.className).not.toContain("bg-card");

    click(host, "YAML");

    expect(modeButton("YAML")?.className).toContain("bg-card");
    expect(modeButton("フォーム")?.className).not.toContain("bg-card");
  });

  it("uses 16px text in its fields so phone browsers do not zoom on focus", () => {
    const { host } = renderPanel("title: a\n");

    expect((input(host, "タイトル") as HTMLInputElement).className).toContain("text-base");
  });

  it("shows the description in a multi-line field and replaces typed line breaks with spaces", () => {
    const { host } = renderPanel("title: a\ndescription: old\n");
    const field = input(host, "説明");
    expect(field).toBeInstanceOf(HTMLTextAreaElement);

    typeInto(field, "first line\nsecond line");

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
    act(() => {
      box.focus();
      box.setSelectionRange(1, 1);
      box.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowUp", bubbles: true }));
    });
    click(host, "astro");

    expect(state.raw).toBe("title: a\ntags:\n  - astro\n  - cms\n");
  });
});

describe("career in profile.md", () => {
  const profile = { articleId: "profile.md", articleType: "page" } as const;
  const raw = `title: Profile
career:
  # 高校
  - start: 2022-04-06
    end: 2025-03-01
    title: 高校 入学
    url: keep-me
  - start: 2025-04-04
    title: 大学 入学
`;
  const openItem = (host: HTMLElement, index: number) =>
    act(() => host.querySelectorAll("summary")[index]?.click());

  it("rewrites only the edited line of one item", () => {
    const { host, state } = renderPanel(raw, raw, [], false, profile);

    openItem(host, 0);
    typeInto(input(host, "題名"), "名電高校 入学");

    expect(state.raw).toBe(raw.replace("高校 入学", "名電高校 入学"));
  });

  it("adds an item to a page that has no career yet, then a second one", () => {
    const { host, state } = renderPanel("title: Profile\n", undefined, [], false, profile);

    click(host, "経歴を追加");
    typeInto(input(host, "開始日"), "2026-03-16");
    typeInto(input(host, "題名"), "入会");
    click(host, "経歴を追加");

    expect(state.raw).toBe(
      "title: Profile\ncareer:\n" +
        "  - start: 2026-03-16\n    end:\n    title: 入会\n    description:\n" +
        "  - start:\n    end:\n    title:\n    description:\n",
    );
  });

  it("removes only the chosen item", () => {
    const { host, state } = renderPanel(raw, raw, [], false, profile);

    openItem(host, 1);
    const buttons = Array.from(host.querySelectorAll("button")).filter(
      (button) => button.textContent === "この経歴を削除",
    );
    act(() => buttons[1]?.click());

    expect(state.raw).toBe(raw.slice(0, raw.indexOf("  - start: 2025-04-04")));
  });

  it("keeps the comment and the quotes of an edited value", () => {
    const quoted = 'career:\n  - start: 2022-04-06 # 入学式\n    title: "高校" # 略称\n';
    const { host, state } = renderPanel(quoted, quoted, [], false, profile);

    openItem(host, 0);
    typeInto(input(host, "題名"), "大学");

    expect(state.raw).toBe(quoted.replace("高校", "大学"));
  });

  it("closes the open item when the list changes elsewhere, so typing cannot hit another item", () => {
    const { host, replaceFromOutside } = renderPanel(raw, raw, [], false, profile);
    openItem(host, 0);
    typeInto(input(host, "題名"), "編集中");
    expect(host.querySelectorAll("details[open]")).toHaveLength(1);

    replaceFromOutside("title: Profile\ncareer:\n  - start: 2025-04-04\n    title: 大学 入学\n");

    expect(host.querySelectorAll("details[open]")).toHaveLength(0);
  });

  it("moves the focus to the new item, and back to the add button after a removal", () => {
    const { host } = renderPanel("career: []\n", undefined, [], false, profile);

    click(host, "経歴を追加");
    expect(document.activeElement).toBe(input(host, "開始日"));

    click(host, "この経歴を削除");
    expect(document.activeElement?.textContent).toBe("経歴を追加");
  });

  it("does not carry a half-typed date over to the item that takes a removed item's place", () => {
    const blankDates = "career:\n  - start:\n    title: a\n  - start:\n    title: b\n";
    const { host } = renderPanel(blankDates, undefined, [], false, profile);
    openItem(host, 0);
    const removedInput = input(host, "開始日");

    click(host, "この経歴を削除");
    openItem(host, 0);

    expect(input(host, "題名").value).toBe("b");
    expect(input(host, "開始日")).not.toBe(removedInput);
  });

  it("shows a date the date picker would leave blank", () => {
    const { host } = renderPanel(
      "career:\n  - start: 2025-04\n    title: a\n",
      undefined,
      [],
      false,
      profile,
    );

    openItem(host, 0);

    expect(input(host, "開始日")).toMatchObject({ type: "text", value: "2025-04" });
  });

  it("leaves a career it cannot show as a list to the YAML editor", () => {
    const { host } = renderPanel("career: text\n", undefined, [], false, profile);

    expect(host.textContent).toContain("YAML で編集してください");
    expect(() => click(host, "経歴を追加")).toThrow();
  });

  it("is not offered on other pages", () => {
    const { host } = renderPanel("title: About\n", undefined, [], false, {
      articleId: "about.md",
      articleType: "page",
    });

    expect(() => click(host, "経歴を追加")).toThrow();
  });
});
