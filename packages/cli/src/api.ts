import { createCmsRpcClient } from "@cms/api-contract/client";
import { authRequired, CliError } from "./errors";

const MAX_READ_ATTEMPTS = 3;
const RETRYABLE_STATUSES = [502, 503, 504];

export const UNKNOWN_WRITE_HINT =
  "保存されたかどうか不明です。`cms article get <id>` で確認してから、必要な場合だけやり直してください。";

export interface ApiOptions {
  origin: string;
  readToken: () => Promise<string>;
  fetch: typeof fetch;
  signal: AbortSignal;
  debug: (line: string) => void;
}

async function toApiError(response: Response, isRead: boolean): Promise<CliError> {
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: unknown; message?: unknown; hint?: string; details?: unknown };
  } | null;
  const error = body?.error;

  if (typeof error?.code === "string" && typeof error.message === "string") {
    return new CliError(error.code, error.message, { hint: error.hint, details: error.details });
  }
  return new CliError(
    "UNEXPECTED_RESPONSE",
    `API の応答が正しくありません（${response.status}）。`,
    {
      hint: isRead ? undefined : UNKNOWN_WRITE_HINT,
    },
  );
}

export function createApi(options: ApiOptions) {
  const { origin, signal, debug } = options;
  let token: Promise<string> | undefined;

  async function send(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const isRead = request.method === "GET";
    const { pathname } = new URL(request.url);

    token ??= options.readToken();
    request.headers.set("cf-access-token", await token);

    for (let attempt = 1; ; attempt++) {
      const canRetry = isRead && attempt < MAX_READ_ATTEMPTS;
      const startedAt = performance.now();
      const log = (result: string | number) => {
        const ms = Math.round(performance.now() - startedAt);
        // The path only: a query can hold what the user searched for.
        debug(`${request.method} ${origin}${pathname} ${result} ${ms}ms attempt=${attempt}`);
      };

      let response: Response;
      try {
        // Not followed, so the token never reaches the redirect's target.
        const streamed = await options.fetch(request.clone(), { redirect: "manual", signal });
        // Read here, so a connection lost halfway through the body counts as a failure too.
        response = new Response(await streamed.text(), streamed);
      } catch (error) {
        log("failed");
        if (canRetry && !signal.aborted) {
          continue;
        }
        const hint = isRead ? "接続を確認してください。" : UNKNOWN_WRITE_HINT;
        throw signal.aborted
          ? new CliError("TIMEOUT", "時間内に応答がありませんでした。", { hint, cause: error })
          : new CliError("NETWORK_ERROR", "API と通信できませんでした。", { hint, cause: error });
      }

      log(response.status);
      if (response.ok) {
        return response;
      }
      // Access answers an invalid or expired token with a redirect to its login page.
      if (response.status >= 300 && response.status < 400) {
        throw authRequired();
      }
      if (!canRetry || !RETRYABLE_STATUSES.includes(response.status)) {
        throw await toApiError(response, isRead);
      }
    }
  }

  return createCmsRpcClient(origin, { fetch: send }).api;
}
