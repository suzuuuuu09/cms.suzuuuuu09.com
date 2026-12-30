export const UPDATE_CLI_HINT = "CLI を更新してください（pnpm --filter @cms/cli install:local）";

export class CliError extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly details?: unknown;

  constructor(
    code: string,
    message: string,
    options: { hint?: string; details?: unknown; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.code = code;
    this.hint = options.hint;
    this.details = options.details;
  }
}

/** A wrong command line, which exits with 2 instead of 1. */
export class UsageError extends CliError {
  constructor(message: string) {
    super("USAGE_ERROR", message, {
      hint: "`cms --help` で使い方を、`cms docs list` で詳細を確認してください。",
    });
  }
}

export function authRequired(): CliError {
  return new CliError("AUTH_REQUIRED", "ログインしていないか、ログインの期限が切れています。", {
    hint: "`cms auth login` を実行し、利用者がブラウザで承認してください。",
  });
}
