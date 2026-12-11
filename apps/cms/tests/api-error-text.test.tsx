// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { ApiErrorText } from "@/components/api-error-text";
import { describeApiError } from "@/lib/api-error-display";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function render(parts: ReturnType<typeof describeApiError>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(createElement(ApiErrorText, { parts })));
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  return host;
}

describe("ApiErrorText (ADR-086 Decision 5)", () => {
  it("renders the error code in a small muted element", () => {
    const host = render(describeApiError({ code: "REVISION_CONFLICT", status: 409 }));

    expect(host.textContent).toContain("ほかの端末で更新されていました。");
    expect(host.textContent).toContain("最新の内容を読み込み直してから、もう一度お試しください。");
    const code = [...host.querySelectorAll("span")].find((el) =>
      el.textContent?.includes("REVISION_CONFLICT"),
    );
    expect(code).toBeDefined();
    expect(code?.className).toContain("text-xs");
    expect(code?.className).toContain("text-muted-foreground");
    // The sentence itself stays at reading size, outside the small code.
    expect(code?.textContent).toBe("（REVISION_CONFLICT）");
  });

  it("renders a code-less HTTP failure without a code element", () => {
    const host = render(describeApiError({ status: 502 }));

    expect(host.textContent).toContain("サーバーでエラーが起きました（HTTP 502）。");
    expect(host.textContent).not.toContain("通信できませんでした");
    expect(host.querySelector("span")).toBeNull();
  });
});
