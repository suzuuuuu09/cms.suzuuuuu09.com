import { CMS_ERROR_CODES, type CmsErrorCode } from "@cms/api-contract/schemas";
import { describe, expect, it } from "vite-plus/test";
import {
  API_ERROR_DISPLAY,
  DEPLOY_STATUS_UNKNOWN_REASON,
  NETWORK_ERROR_MESSAGE,
  describeApiError,
  describeThrownError,
  formatApiErrorDisplay,
} from "@/lib/api-error-display";
import { ApiResponseError, parseApiErrorResponse } from "@/lib/sync-polling";

describe("API error display (ADR-086 Decision 5)", () => {
  it("has Japanese wording for every server error code", () => {
    for (const code of CMS_ERROR_CODES) {
      const entry: { message: string; hint: string } = API_ERROR_DISPLAY[code];
      expect(entry.message, code).toContain("。");
      expect(entry.hint, code).toContain("。");
      expect(entry.message, code).not.toMatch(/[a-z]{4,}\s[a-z]{4,}\s[a-z]{3,}/);
    }
  });

  it("shows the Japanese sentence, the next step, and the code", () => {
    expect(formatApiErrorDisplay({ code: "REVISION_CONFLICT" })).toBe(
      "ほかの端末で更新されていました。 最新の内容を読み込み直してから、もう一度お試しください。（REVISION_CONFLICT）",
    );
  });

  it("prefers the server hint over the table's default next step", () => {
    expect(formatApiErrorDisplay({ code: "NOT_FOUND", hint: "サーバーからの指示です。" })).toBe(
      "対象が見つかりませんでした。 サーバーからの指示です。（NOT_FOUND）",
    );
  });

  it("falls back to the Japanese next step when the server hint is English", () => {
    // The server hint is shared with the CLI and written in English, so
    // showing it as-is would put English on screen.
    const text = formatApiErrorDisplay({
      code: "SLUG_ALREADY_USED",
      hint: "Choose a different slug.",
    });
    expect(text).toBe(
      "この slug はすでに使われています。 別の slug を指定してください。（SLUG_ALREADY_USED）",
    );
    expect(text).not.toContain("Choose a different slug.");
  });

  it("never uses the server's English message as the main sentence", () => {
    const text = formatApiErrorDisplay({ code: "INTERNAL_ERROR" });
    expect(text).not.toContain("Request processing failed");
    expect(text).toContain("（INTERNAL_ERROR）");
  });

  it("keeps Japanese words for a code the table does not know yet", () => {
    const text = formatApiErrorDisplay({ code: "SOME_FUTURE_CODE" });
    expect(text).toContain("サーバーでエラーが発生しました。");
    expect(text).toContain("（SOME_FUTURE_CODE）");
  });

  it("uses a Japanese hint even for a code the table does not know yet", () => {
    expect(formatApiErrorDisplay({ code: "SOME_FUTURE_CODE", hint: "日本語の指示です。" })).toBe(
      "サーバーでエラーが発生しました。 日本語の指示です。（SOME_FUTURE_CODE）",
    );
    expect(formatApiErrorDisplay({ code: "SOME_FUTURE_CODE", hint: "Do something." })).toBe(
      "サーバーでエラーが発生しました。 もう一度お試しください。（SOME_FUTURE_CODE）",
    );
  });

  it("separates HTTP failures without a code from communication failures", () => {
    expect(describeApiError({ status: 502 })).toEqual({
      message: "サーバーでエラーが起きました（HTTP 502）。",
      nextStep: "時間をおいてもう一度お試しください。",
    });
    const text = formatApiErrorDisplay({ status: 502 });
    expect(text).toContain("HTTP 502");
    expect(text).not.toContain("通信できませんでした");
  });

  it("does not call a non-JSON HTTP reply a communication failure", async () => {
    const parsed = await parseApiErrorResponse(
      new Response("<html><body>Bad Gateway</body></html>", { status: 502 }),
    );
    expect(parsed.status).toBe(502);
    const text = formatApiErrorDisplay(parsed);
    expect(text).toContain("サーバーでエラーが起きました（HTTP 502）。");
    expect(text).not.toContain(NETWORK_ERROR_MESSAGE);
  });

  it("splits a coded error into message, next step, and code", () => {
    expect(describeApiError({ code: "REVISION_CONFLICT", status: 409 })).toEqual({
      message: "ほかの端末で更新されていました。",
      nextStep: "最新の内容を読み込み直してから、もう一度お試しください。",
      code: "REVISION_CONFLICT",
    });
    expect(describeApiError({})).toEqual({ message: NETWORK_ERROR_MESSAGE });
  });

  it("reports a missing or unreadable reply as a communication failure", () => {
    expect(formatApiErrorDisplay({})).toBe(NETWORK_ERROR_MESSAGE);
    expect(describeThrownError(new TypeError("Failed to fetch"))).toBe(NETWORK_ERROR_MESSAGE);
    expect(describeThrownError(undefined)).toBe(NETWORK_ERROR_MESSAGE);
  });

  it("formats an error carrying its parsed API body", () => {
    const error = new ApiResponseError(
      { status: 409, code: "REVISION_CONFLICT" as CmsErrorCode },
      "Revision mismatch for 'blog/x.md'.",
    );
    expect(describeThrownError(error)).toBe(formatApiErrorDisplay({ code: "REVISION_CONFLICT" }));
  });

  it("keeps an already-Japanese local error sentence as written", () => {
    expect(describeThrownError(new Error("画像を変換できませんでした。"))).toBe(
      "画像を変換できませんでした。",
    );
  });

  it("names the possible reasons an unknown deploy state happens", () => {
    expect(DEPLOY_STATUS_UNKNOWN_REASON).toContain("GitHub の実行を読み取れなかった");
    expect(DEPLOY_STATUS_UNKNOWN_REASON).toContain("権限がないなど");
    expect(DEPLOY_STATUS_UNKNOWN_REASON).toContain("10分で確定しなかった");
    expect(DEPLOY_STATUS_UNKNOWN_REASON).not.toContain("見つからない");
  });
});
