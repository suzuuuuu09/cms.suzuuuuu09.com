// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { ConflictResolutionView } from "@/components/conflict-resolution-view";
import type { PendingConflict } from "@/lib/article-merge";

const CONFLICT: PendingConflict = {
  kind: "conflict",
  reason: "hunks",
  frontmatter: [{ kind: "ok", text: "title: 記事\n" }],
  body: [
    { kind: "ok", text: "# 見出し\n\n" },
    {
      kind: "conflict",
      local: "本文（端末）\n",
      base: "本文（元の内容）\n",
      remote: "本文（別端末）\n",
    },
    {
      kind: "conflict",
      local: "末尾（端末）\n",
      base: "末尾（元の内容）\n",
      remote: "末尾（別端末）\n",
    },
  ],
  local: { body: "端末の本文", frontmatterRaw: "title: 記事\n" },
  remote: { body: "リモートの本文", frontmatterRaw: "title: 記事\n", revision: "rev-2" },
  bodyChoices: ["local"],
  frontmatterChoices: [],
};

type ViewProps = Parameters<typeof ConflictResolutionView>[0];

async function mountView(initial: ViewProps) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let current = initial;
  const render = async () => {
    await act(async () => {
      root.render(createElement(ConflictResolutionView, current));
    });
  };
  await render();
  return {
    host,
    rerender: async (next: Partial<ViewProps>) => {
      current = { ...current, ...next };
      await render();
    },
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function baseProps(overrides: Partial<ViewProps> = {}): ViewProps {
  return {
    conflict: CONFLICT,
    error: null,
    saving: false,
    canResolve: false,
    onChoose: vi.fn(),
    onResolve: vi.fn(),
    ...overrides,
  };
}

describe("conflict resolution view (remaining hunks and reasons)", () => {
  it("shows how many hunks are still unselected and why saving is disabled", async () => {
    const view = await mountView(baseProps());
    try {
      expect(view.host.textContent).toContain("未選択の箇所があと1件あります。");
      expect(view.host.textContent).toContain(
        "未選択の箇所があと1件あるため、解決して保存できません。",
      );
      expect(view.host.textContent).toContain("選んだ内容はこの端末に自動で保存されます。");
      expect(view.host.textContent).toContain("続きから解決できます");

      const save = [...view.host.querySelectorAll("button")].find(
        (button) => button.textContent === "解決して保存",
      );
      expect(save?.hasAttribute("disabled")).toBe(true);
      const reasonId = save?.getAttribute("aria-describedby");
      expect(reasonId).toBeTruthy();
      expect(view.host.querySelector(`#${reasonId}`)?.textContent).toContain(
        "未選択の箇所があと1件あるため",
      );

      const jump = [...view.host.querySelectorAll("a")].find(
        (link) => link.textContent === "最初の未選択箇所へ",
      );
      expect(jump?.getAttribute("href")).toBe("#conflict-hunk-body-1");
      expect(view.host.querySelector("#conflict-hunk-body-1")?.textContent).toContain(
        "末尾（端末）",
      );
    } finally {
      await view.unmount();
    }
  });

  it("shows the base text in a collapsed section and explains the both order once", async () => {
    const view = await mountView(baseProps());
    try {
      const details = [...view.host.querySelectorAll("details")];
      // One top-level "詳しく" plus one collapsed base section per hunk.
      expect(details).toHaveLength(3);
      const baseDetails = details.filter((el) =>
        el.textContent?.includes("元の内容（編集開始時点）"),
      );
      expect(baseDetails).toHaveLength(2);
      expect(baseDetails[0]?.textContent).toContain("本文（元の内容）");
      // The both-order note lives once in the top "詳しく", not per card.
      const bothNote = "「両方残す」では、この端末の内容の後にリモートの内容が続きます。";
      expect(view.host.textContent?.split(bothNote)).toHaveLength(2);
      expect(
        details.some(
          (el) =>
            el.querySelector("summary")?.textContent === "詳しく" &&
            el.textContent.includes(bothNote),
        ),
      ).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  it("reports that every hunk is chosen once the last one is picked", async () => {
    const onChoose = vi.fn();
    const view = await mountView(baseProps({ onChoose }));
    try {
      const remoteButtons = [...view.host.querySelectorAll("button")].filter(
        (button) => button.textContent === "リモートを採用",
      );
      await act(async () => {
        remoteButtons[1]?.click();
      });
      expect(onChoose).toHaveBeenCalledWith("body", 1, "remote");

      await view.rerender({
        conflict: { ...CONFLICT, bodyChoices: ["local", "remote"] },
        canResolve: true,
      });
      expect(view.host.textContent).toContain("すべての箇所を選んでいます。");
      expect(view.host.textContent).not.toContain("未選択の箇所があと");
      const save = [...view.host.querySelectorAll("button")].find(
        (button) => button.textContent === "解決して保存",
      );
      expect(save?.hasAttribute("disabled")).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  it("marks the chosen side with the shared segment look (ADR-089)", async () => {
    const view = await mountView(baseProps());
    try {
      const localButtons = [...view.host.querySelectorAll("button")].filter(
        (button) => button.textContent === "この端末を採用",
      );
      // The first hunk already has the local side chosen.
      expect(localButtons[0]?.getAttribute("aria-pressed")).toBe("true");
      expect(localButtons[0]?.className).toContain("bg-accent");
      expect(localButtons[0]?.className).toContain("font-semibold");
      expect(localButtons[0]?.className).not.toContain("font-bold");
      expect(localButtons[0]?.className).not.toContain("underline");
      expect(localButtons[1]?.getAttribute("aria-pressed")).toBe("false");
      expect(localButtons[1]?.className).not.toContain("bg-accent");
      expect(localButtons[1]?.className).not.toContain("underline");
    } finally {
      await view.unmount();
    }
  });

  it("offers no resolve-later exit even though choices are saved on the device", async () => {
    const view = await mountView(baseProps());
    try {
      // No way out of the stopped state (ADR-060 §4): the autosave note stays,
      // but there is no button that closes the view with the conflict open.
      expect(view.host.textContent).toContain("選んだ内容はこの端末に自動で保存されます。");
      expect(view.host.textContent).not.toContain("後で解決する");
    } finally {
      await view.unmount();
    }
  });

  it("shows a caller-supplied disabled reason when every hunk is chosen", async () => {
    const resolved: PendingConflict = { ...CONFLICT, bodyChoices: ["local", "remote"] };
    const view = await mountView(
      baseProps({
        conflict: resolved,
        canResolve: false,
        resolveDisabledReason: "別タブで同じ記事を編集中のため、解決して保存できません。",
      }),
    );
    try {
      expect(view.host.textContent).toContain(
        "別タブで同じ記事を編集中のため、解決して保存できません。",
      );
    } finally {
      await view.unmount();
    }
  });

  it("explains that no base text exists when the base is missing", async () => {
    const missingBase: PendingConflict = {
      ...CONFLICT,
      reason: "missing-base",
      body: [{ kind: "conflict", local: "端末の全文", base: "", remote: "リモートの全文" }],
      bodyChoices: [],
    };
    const view = await mountView(baseProps({ conflict: missingBase }));
    try {
      expect(view.host.textContent).toContain(
        "編集開始時点の内容が端末に残っていないため、元の内容を表示できません。",
      );
      // Only the top-level "詳しく" remains; there is no base section to open.
      const details = [...view.host.querySelectorAll("details")];
      expect(details).toHaveLength(1);
      expect(details[0]?.querySelector("summary")?.textContent).toBe("詳しく");
    } finally {
      await view.unmount();
    }
  });
});
