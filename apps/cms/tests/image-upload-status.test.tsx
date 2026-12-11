// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { ImageUploadStatus, type ImageUploadJobView } from "@/components/image-upload-status";

type StatusProps = Parameters<typeof ImageUploadStatus>[0];

function job(overrides: Partial<ImageUploadJobView>): ImageUploadJobView {
  return {
    id: "job-1",
    fileName: "photo.png",
    phase: "done",
    progressPercent: null,
    message: null,
    canRetry: false,
    ...overrides,
  };
}

async function mountStatus(initial: StatusProps) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(ImageUploadStatus, initial));
  });
  return {
    host,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function baseProps(overrides: Partial<StatusProps> = {}): StatusProps {
  return {
    jobs: [],
    onCancel: vi.fn(),
    onRetry: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

describe("image upload status (inserted vs not inserted)", () => {
  it("marks a completed upload whose reference was inserted", async () => {
    const view = await mountStatus(
      baseProps({ jobs: [job({ inserted: true, assetKey: "assets/photo-1.webp" })] }),
    );
    try {
      expect(view.host.textContent).toContain("完了（本文に挿入済み）");
      expect(
        [...view.host.querySelectorAll("button")].some(
          (button) => button.textContent === "本文に挿入",
        ),
      ).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  it("distinguishes a stored file that was not inserted and offers the insert button", async () => {
    const onInsertAsset = vi.fn();
    const view = await mountStatus(
      baseProps({
        jobs: [
          job({
            inserted: false,
            assetKey: "assets/photo-1.webp",
            message: "コードブロックの中のため、画像の参照を挿入できませんでした。",
          }),
        ],
        onInsertAsset,
      }),
    );
    try {
      expect(view.host.textContent).toContain("完了（保存済み・本文には未挿入）");
      expect(view.host.textContent).toContain("コードブロックの中のため");
      expect(view.host.textContent).toContain("ファイル自体は保存されています。");
      expect(view.host.textContent).toContain("画像タブからいつでも挿入できます。");

      const insert = [...view.host.querySelectorAll("button")].find(
        (button) => button.textContent === "本文に挿入",
      );
      expect(insert).toBeTruthy();
      await act(async () => {
        insert?.click();
      });
      expect(onInsertAsset).toHaveBeenCalledWith("job-1");
    } finally {
      await view.unmount();
    }
  });

  it("names a stored video as a video in the not-inserted guidance", async () => {
    const view = await mountStatus(
      baseProps({
        jobs: [
          job({
            inserted: false,
            kind: "video",
            assetKey: "assets/clip-1.mp4",
            message: "エディターが開いていないため、動画の参照を挿入できませんでした。",
          }),
        ],
      }),
    );
    try {
      expect(view.host.textContent).toContain("動画自体は保存されています。");
      expect(view.host.textContent).not.toContain("画像自体は保存されています。");
    } finally {
      await view.unmount();
    }
  });

  it("shows no insert button when the caller has not wired insertion", async () => {
    const view = await mountStatus(
      baseProps({
        jobs: [job({ inserted: false, assetKey: "assets/photo-1.webp" })],
      }),
    );
    try {
      expect(view.host.textContent).toContain("完了（保存済み・本文には未挿入）");
      expect(view.host.textContent).not.toContain("本文に挿入");
    } finally {
      await view.unmount();
    }
  });

  it("keeps the previous plain completion display while inserted is unknown", async () => {
    const view = await mountStatus(
      baseProps({
        jobs: [
          job({ message: "エディターが開いていないため、画像の参照を挿入できませんでした。" }),
        ],
      }),
    );
    try {
      expect(view.host.textContent).toContain("完了");
      expect(view.host.textContent).not.toContain("本文に挿入済み");
      expect(view.host.textContent).not.toContain("本文には未挿入");
      expect(view.host.textContent).toContain(
        "エディターが開いていないため、画像の参照を挿入できませんでした。",
      );
    } finally {
      await view.unmount();
    }
  });
});
