// @vitest-environment happy-dom
import { createCmsRpcClient } from "@cms/api-contract/client";
import type {
  ArticleSummary,
  DeployStatusResult,
  PublicationCheckResult,
} from "@cms/api-contract/schemas";
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ArticleList } from "@/components/article-list";
import { ConfirmActionDialog } from "@/components/confirm-action-dialog";
import { DeleteArticleDialog } from "@/components/delete-article-dialog";
import { DuplicateArticleDialog } from "@/components/duplicate-article-dialog";
import { MissingArticleBanner } from "@/components/missing-article-banner";
import { NewArticleDialog } from "@/components/new-article-dialog";
import { PublishArticleDialog } from "@/components/publish-article-dialog";
import { SettingsDialog } from "@/components/settings-dialog";
import {
  DIALOG_BODY_CLASS,
  DIALOG_CLASS,
  DIALOG_FOOTER_CLASS,
  DIALOG_FRAME_CLASS,
} from "@/components/ui/styles";
import { SlugAndTitleFields } from "@/components/slug-and-title-fields";
import { watchDeployStatus } from "@/lib/deploy-status-store";
import { wait } from "./test-utils";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567";
const RUN_URL = "https://github.com/owner/repo/actions/runs/42";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  window.history.replaceState(null, "", "/edit");
});

function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(element);
  });
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

function buttonNamed(scope: HTMLElement, name: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll("button")].find((button) => button.textContent === name);
}

function dialogOf(host: HTMLElement): HTMLDialogElement {
  const dialog = host.querySelector<HTMLDialogElement>("dialog");
  if (!dialog) {
    throw new Error("dialog not found");
  }
  return dialog;
}

async function click(button: HTMLButtonElement | undefined) {
  if (!button) {
    throw new Error("button not found");
  }
  await act(async () => {
    button.click();
    await wait(30);
  });
}

const EMPTY_CHECK: PublicationCheckResult = {
  action: "publish",
  frontmatterIssues: [],
  referenceIssues: [],
  assetsToCopy: [],
  missingAssets: [],
};

function article(id: string, extra: Partial<ArticleSummary> = {}): ArticleSummary {
  return {
    id,
    type: "blog",
    slug: id,
    title: "記事",
    tags: [],
    status: "published",
    hasDraft: false,
    onMain: true,
    revision: "r1",
    updatedAt: "2026-01-01T00:00:00Z",
    updatedBy: "web",
    ...extra,
  };
}

describe("confirm dialogs naming the article", () => {
  it("shows the article title in the publish dialog", async () => {
    const host = mount(
      createElement(PublishArticleDialog, {
        published: false,
        disabled: false,
        articleId: "blog/mine.md",
        articleTitle: "私の記事",
        onPrepare: async () => ({ kind: "ready" as const, check: EMPTY_CHECK }),
        onPublish: async () => expect.unreachable("not publishing"),
      }),
    );

    await click(buttonNamed(host, "公開"));

    expect(dialogOf(host).textContent).toContain("私の記事");
    expect(buttonNamed(dialogOf(host), "公開する")?.disabled).toBe(false);
  });

  it("shows the article ID in the delete dialog when the article is untitled", async () => {
    const host = mount(
      createElement(DeleteArticleDialog, {
        disabled: false,
        articleId: "blog/untitled.md",
        articleTitle: "",
        onPrepare: async () => ({ kind: "ready" as const, backlinks: [] }),
        onDelete: async () => expect.unreachable("not deleting"),
      }),
    );

    await click(buttonNamed(host, "削除"));

    expect(dialogOf(host).textContent).toContain("blog/untitled.md");
  });

  it("re-checks in place when the preparation failed", async () => {
    const onPrepare = vi
      .fn()
      .mockResolvedValueOnce({ kind: "error" as const, message: "確認に失敗しました。" })
      .mockResolvedValue({ kind: "ready" as const, check: EMPTY_CHECK });
    const host = mount(
      createElement(PublishArticleDialog, {
        published: false,
        disabled: false,
        articleTitle: "再確認する記事",
        onPrepare,
        onPublish: async () => expect.unreachable("not publishing"),
      }),
    );

    await click(buttonNamed(host, "公開"));
    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain("確認に失敗しました。");
    expect(buttonNamed(dialog, "公開する")?.disabled).toBe(true);

    await click(buttonNamed(dialog, "再試行"));

    expect(onPrepare).toHaveBeenCalledTimes(2);
    expect(dialog.textContent).not.toContain("確認に失敗しました。");
    expect(buttonNamed(dialog, "公開する")?.disabled).toBe(false);
  });

  it("offers to close and fix the Frontmatter when publishing is blocked", async () => {
    const host = mount(
      createElement(PublishArticleDialog, {
        published: false,
        disabled: false,
        articleTitle: "直す記事",
        onPrepare: async () => ({
          kind: "ready" as const,
          check: {
            ...EMPTY_CHECK,
            frontmatterIssues: [{ field: "category", message: "カテゴリが未指定です。" }],
          },
        }),
        onPublish: async () => expect.unreachable("not publishing"),
      }),
    );

    await click(buttonNamed(host, "公開"));
    const dialog = dialogOf(host);
    expect(dialog.open).toBe(true);

    await click(buttonNamed(dialog, "閉じて Frontmatter を直す"));

    expect(dialog.open).toBe(false);
  });
});

describe("new article dialog while submitting", () => {
  it("cannot be cancelled or closed with Esc until the create request settles", async () => {
    const client = createCmsRpcClient("http://cms.local", {
      fetch: () => new Promise<Response>(() => {}),
    });
    const host = mount(createElement(NewArticleDialog, { client, onCreated: () => {} }));
    const trigger = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("新規作成"),
    );
    await click(trigger);
    const dialog = dialogOf(host);

    const slugInput = dialog.querySelector<HTMLInputElement>("input:not([type='radio'])");
    if (!slugInput) {
      throw new Error("slug input not found");
    }
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        slugInput,
        "new-post",
      );
      slugInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await click(buttonNamed(dialog, "作成"));

    expect(buttonNamed(dialog, "キャンセル")?.disabled).toBe(true);
    const cancel = new Event("cancel", { bubbles: true, cancelable: true });
    await act(async () => {
      dialog.dispatchEvent(cancel);
    });
    expect(cancel.defaultPrevented).toBe(true);
    expect(dialog.open).toBe(true);
  });
});

describe("new article kind radios on touch pointers", () => {
  it("gives each radio label a 44px coarse-pointer height without resizing the radio", async () => {
    const client = createCmsRpcClient("http://cms.local", {
      fetch: () => new Promise<Response>(() => {}),
    });
    const host = mount(createElement(NewArticleDialog, { client, onCreated: () => {} }));
    const trigger = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("新規作成"),
    );
    await click(trigger);
    const dialog = dialogOf(host);

    const labels = [...dialog.querySelectorAll("label")].filter((label) =>
      label.querySelector("input[type='radio']"),
    );
    expect(labels.map((label) => label.textContent)).toEqual(["ブログ", "作品"]);
    for (const label of labels) {
      expect(label.className).toContain("pointer-coarse:min-h-11");
      expect(label.querySelector("input[type='radio']")?.className).not.toContain("min-h-11");
    }
  });
});

describe("slug field hint", () => {
  it("summarises the format and keeps the limit under 詳しく", () => {
    const host = mount(
      createElement(SlugAndTitleFields, {
        type: "blog",
        slug: "",
        title: "",
        error: null,
        onSlugChange: () => {},
        onTitleChange: () => {},
      }),
    );

    expect(host.textContent).toContain("半角英小文字・数字・ハイフン（例：my-article-1）");
    expect(host.textContent).toContain("120文字以内");

    const input = host.querySelector<HTMLInputElement>("input");
    const describedBy = input?.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toContain(
      "半角英小文字・数字・ハイフン（例：my-article-1）",
    );
    expect(document.getElementById(describedBy)?.textContent).not.toContain("120文字以内");

    const details = host.querySelector("details");
    expect(details?.querySelector("summary")?.textContent).toBe("詳しく");
    expect(details?.textContent).toContain("120文字以内");
    expect(details?.textContent).toContain("blog/<slug>.md");
  });
});

describe("missing article banner", () => {
  it("explains what recreating and discarding each do", () => {
    const host = mount(
      createElement(MissingArticleBanner, {
        articleType: "blog",
        hasUnsyncedChange: true,
        recreateSlug: "restored",
        recreating: false,
        recreateError: null,
        onChangeRecreateSlug: () => {},
        onRecreate: () => {},
        onDiscardLocal: () => {},
      }),
    );

    expect(host.textContent).toContain(
      "端末内の未同期の変更を引き継いで、新しい記事として作り直します。",
    );
    expect(host.textContent).toContain("端末内の未同期の変更を削除します。元に戻せません。");
  });

  it("shows the list button without the duplicate back link when onOpenList is given (ADR-089)", () => {
    const host = mount(
      createElement(MissingArticleBanner, {
        articleType: "blog",
        hasUnsyncedChange: false,
        recreateSlug: "",
        recreating: false,
        recreateError: null,
        onChangeRecreateSlug: () => {},
        onRecreate: () => {},
        onDiscardLocal: () => {},
        onOpenList: () => {},
      }),
    );

    expect(buttonNamed(host, "記事一覧を開く")).toBeTruthy();
    expect(host.querySelector('a[href="/edit"]')).toBeNull();
    expect(host.textContent).not.toContain("記事一覧へ戻る");

    const linkHost = mount(
      createElement(MissingArticleBanner, {
        articleType: "blog",
        hasUnsyncedChange: false,
        recreateSlug: "",
        recreating: false,
        recreateError: null,
        onChangeRecreateSlug: () => {},
        onRecreate: () => {},
        onDiscardLocal: () => {},
      }),
    );
    expect(linkHost.querySelector('a[href="/edit"]')?.textContent).toContain("記事一覧へ戻る");
    expect(buttonNamed(linkHost, "記事一覧を開く")).toBeUndefined();
  });
});

describe("article list usability", () => {
  function renderList(articles: ArticleSummary[], extra: { loading?: boolean } = {}) {
    const host = mount(
      createElement(ArticleList, {
        articles,
        currentId: null,
        currentType: null,
        unsyncedIds: new Set<string>(),
        ...extra,
      }),
    );
    return host;
  }

  it("shows each row's update time", () => {
    const host = renderList([article("blog/dated.md")]);

    expect(host.textContent).toMatch(/更新\s*2026/);
  });

  it("clears the filters when nothing matches", async () => {
    const host = renderList([article("blog/kept.md", { title: "残る記事" })]);
    const search = host.querySelector<HTMLInputElement>('input[type="search"]');
    if (!search) {
      throw new Error("search input not found");
    }
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        search,
        "存在しない",
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(host.textContent).toContain("条件に合う記事はありません。");
    await click(buttonNamed(host, "絞り込みをクリア"));

    expect(host.textContent).toContain("残る記事");
    expect(search.value).toBe("");
  });

  it("distinguishes loading from an empty kind", () => {
    const loadingHost = renderList([], { loading: true });
    expect(loadingHost.textContent).toContain("読み込み中…");
    expect(loadingHost.textContent).not.toContain("この種別の記事はありません。");

    const emptyHost = renderList([], { loading: false });
    expect(emptyHost.textContent).toContain("この種別の記事はありません。");
    expect(emptyHost.textContent).not.toContain("読み込み中…");
  });

  it("shows a recent deploy success beside the publication state", async () => {
    watchDeployStatus("blog/deploy-ok.md", COMMIT_SHA, async () => ({
      status: "success",
      runUrl: null,
    }));
    await act(async () => {
      await wait(20);
    });

    const host = renderList([article("blog/deploy-ok.md")]);

    expect(host.textContent).toContain("デプロイ成功");
  });

  it("shows an unknown deploy status in the list and stops polling on it", async () => {
    vi.useFakeTimers();
    const loadDeployStatus = vi.fn(async () => ({ status: "unknown" as const, runUrl: null }));
    try {
      watchDeployStatus("blog/deploy-unknown.md", COMMIT_SHA, loadDeployStatus);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const host = renderList([article("blog/deploy-unknown.md")]);

      expect(host.textContent).toContain("デプロイ状態不明");
      expect(loadDeployStatus).toHaveBeenCalledTimes(1);

      // Unknown is settled (ADR-083): no further reads are scheduled.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(loadDeployStatus).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("recent deploy status after the publish dialog closes (ADR-086 Decision 4)", () => {
  it("keeps polling in the tab and shows the failure in the list", async () => {
    vi.useFakeTimers();
    const loadDeployStatus = vi
      .fn<(commitSha: string) => Promise<DeployStatusResult>>()
      .mockResolvedValueOnce({ status: "pending", runUrl: null })
      .mockResolvedValue({ status: "failure", runUrl: RUN_URL });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(
            Fragment,
            null,
            createElement(PublishArticleDialog, {
              published: false,
              disabled: false,
              articleId: "blog/after-close.md",
              articleTitle: "閉じた後の記事",
              onPrepare: async () => ({ kind: "ready" as const, check: EMPTY_CHECK }),
              onPublish: async () => ({ kind: "success" as const, commitSha: COMMIT_SHA }),
              onLoadDeployStatus: loadDeployStatus,
            }),
            createElement(
              "div",
              { id: "list-under-test" },
              createElement(ArticleList, {
                articles: [article("blog/after-close.md", { title: "閉じた後の記事" })],
                currentId: null,
                currentType: null,
                unsyncedIds: new Set<string>(),
              }),
            ),
          ),
        );
      });

      await act(async () => {
        buttonNamed(host, "公開")?.click();
        await vi.advanceTimersByTimeAsync(0);
      });
      const dialog = dialogOf(host);
      const list = host.querySelector("#list-under-test");
      if (!list) {
        throw new Error("list not found");
      }

      await act(async () => {
        buttonNamed(dialog, "公開する")?.click();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(loadDeployStatus).toHaveBeenCalledTimes(1);
      expect(list.textContent).toContain("デプロイ中");
      // Routine states are plain words; only a failure gets a badge (ADR-105).
      const badgeLabels = () =>
        [...list.querySelectorAll(".rounded-sm.border")].map((badge) => badge.textContent);
      expect(badgeLabels()).toEqual([]);

      await act(async () => {
        buttonNamed(dialog, "閉じる")?.click();
      });
      expect(dialog.open).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(loadDeployStatus).toHaveBeenCalledTimes(2);
      expect(badgeLabels()).toEqual(["デプロイ失敗"]);
      expect(list.querySelector(".rounded-sm.border")?.className).toContain("bg-destructive");
      const link = list.querySelector<HTMLAnchorElement>(`a[href="${RUN_URL}"]`);
      expect(link?.textContent).toContain("GitHub の実行を見る");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.useRealTimers();
    }
  });
});

describe("dialogs returning focus to their opener", () => {
  it("returns focus to the confirm dialog's trigger and describes the dialog", async () => {
    const host = mount(
      createElement(ConfirmActionDialog<string>, {
        triggerLabel: "対象操作",
        disabled: false,
        heading: "確認",
        description: "実行前の説明です。",
        preparingLabel: "準備中…",
        prepareErrorMessage: "準備に失敗しました。",
        actionErrorMessage: "実行に失敗しました。",
        successLabel: "完了しました",
        confirmLabel: "実行する",
        confirmingLabel: "実行中…",
        onPrepare: async () => ({ kind: "ready" as const, value: "ready" }),
        onAction: async () => expect.unreachable("not acting"),
        children: () => null,
      }),
    );
    const trigger = buttonNamed(host, "対象操作");
    await click(trigger);
    const dialog = dialogOf(host);
    expect(dialog.open).toBe(true);

    const describedBy = dialog.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toContain("実行前の説明です。");

    await click(buttonNamed(dialog, "キャンセル"));

    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("returns focus to the new-article trigger", async () => {
    const client = createCmsRpcClient("http://cms.local", {
      fetch: () => new Promise<Response>(() => {}),
    });
    const host = mount(createElement(NewArticleDialog, { client, onCreated: () => {} }));
    const trigger = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("新規作成"),
    );
    await click(trigger);
    const dialog = dialogOf(host);

    const radios = [...dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((radio) => radio.value)).toEqual(["blog", "product"]);

    await click(buttonNamed(dialog, "キャンセル"));

    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("returns focus to the duplicate dialog's trigger", async () => {
    const host = mount(
      createElement(DuplicateArticleDialog, {
        type: "blog",
        disabled: false,
        readSourceTitle: () => "元の題名",
        onDuplicate: async () => null,
      }),
    );
    const trigger = buttonNamed(host, "複製");
    await click(trigger);
    const dialog = dialogOf(host);
    expect(dialog.open).toBe(true);

    await click(buttonNamed(dialog, "キャンセル"));

    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("returns focus to the settings dialog's icon trigger", async () => {
    const client = createCmsRpcClient("http://cms.local", {
      fetch: () => new Promise<Response>(() => {}),
    });
    const host = mount(createElement(SettingsDialog, { client }));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="設定"]');
    await click(trigger);
    const dialog = dialogOf(host);
    expect(dialog.open).toBe(true);

    await click(buttonNamed(dialog, "閉じる"));

    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });
});

describe("closing a modal (ADR-100)", () => {
  async function press(target: Element, releaseOn = target) {
    await act(async () => {
      target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      releaseOn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  function mountDuplicate() {
    return mount(
      createElement(DuplicateArticleDialog, {
        type: "blog",
        disabled: false,
        readSourceTitle: () => "元の題",
        onDuplicate: async () => null,
      }),
    );
  }

  it("closes on a click outside, but not inside", async () => {
    const host = mountDuplicate();
    await click(buttonNamed(host, "複製"));
    const dialog = dialogOf(host);

    await press(dialog.querySelector("h2")!);
    expect(dialog.open).toBe(true);

    await press(dialog);
    expect(dialog.open).toBe(false);
  });

  it("stays open when a drag that began in a field ends outside", async () => {
    const host = mountDuplicate();
    await click(buttonNamed(host, "複製"));
    const dialog = dialogOf(host);

    await press(dialog.querySelector("input")!, dialog);

    expect(dialog.open).toBe(true);
  });
});

describe("confirm dialog frame (ADR-089)", () => {
  it("keeps the footer outside the scrolling body, directly under the frame", async () => {
    const host = mount(
      createElement(ConfirmActionDialog<string>, {
        triggerLabel: "対象操作",
        disabled: false,
        heading: "確認",
        description: "実行前の説明です。",
        preparingLabel: "準備中…",
        prepareErrorMessage: "準備に失敗しました。",
        actionErrorMessage: "実行に失敗しました。",
        successLabel: "完了しました",
        confirmLabel: "実行する",
        confirmingLabel: "実行中…",
        onPrepare: async () => ({ kind: "ready" as const, value: "ready" }),
        onAction: async () => expect.unreachable("not acting"),
        children: () => null,
      }),
    );
    await click(buttonNamed(host, "対象操作"));
    const dialog = dialogOf(host);

    expect(dialog.className).toBe(DIALOG_CLASS);
    const frame = dialog.firstElementChild;
    expect(frame?.className).toBe(DIALOG_FRAME_CLASS);

    const body = [...(frame?.children ?? [])].find(
      (element) => element.className === DIALOG_BODY_CLASS,
    );
    const footer = [...(frame?.children ?? [])].find(
      (element) => element.className === DIALOG_FOOTER_CLASS,
    );
    expect(body).toBeDefined();
    expect(footer).toBeDefined();
    expect(footer?.parentElement).toBe(frame);
    expect(body?.contains(footer)).toBe(false);
  });
});

describe("selected states in the indigo accent (ADR-088)", () => {
  it("marks the chosen kind tab with the band and the open article with a fill", () => {
    const host = mount(
      createElement(ArticleList, {
        articles: [article("blog/open.md", { title: "開いている記事" })],
        currentId: "blog/open.md",
        currentType: "blog",
        unsyncedIds: new Set<string>(),
      }),
    );

    const chosenTab = buttonNamed(host, "ブログ");
    expect(chosenTab?.getAttribute("aria-pressed")).toBe("true");
    expect(chosenTab?.className).toContain("text-primary");
    // Both tab states share one weight so selection never shifts neighbours;
    // colour and the band carry the selection.
    expect(chosenTab?.className).toContain("font-medium");
    expect(chosenTab?.className).toContain("border-b-2");
    expect(chosenTab?.className).toContain("-mb-px");
    expect(chosenTab?.className).toContain("border-primary");
    expect(chosenTab?.className).not.toContain("font-bold");
    expect(chosenTab?.className).not.toContain("underline");
    expect(buttonNamed(host, "作品")?.className).not.toContain("border-primary");

    const currentRow = host.querySelector('a[aria-current="page"]');
    expect(currentRow).not.toBeNull();
    expect(currentRow?.className).toContain("aria-[current=page]:bg-accent");
    const title = currentRow?.querySelector("span");
    expect(title?.className).toContain("text-[15px]");
    // Weight marks the open article too, so the cue is not colour alone
    // (ADR-100: a quieter step up, medium over the regular rows).
    expect(title?.className).toContain("font-medium");
    expect(title?.className).toContain("line-clamp-2");
    expect(title?.className).toContain("text-accent-foreground");
    expect(title?.textContent).toContain("開いている記事");
  });
});
