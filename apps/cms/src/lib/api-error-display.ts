import { CMS_ERROR_CODES, type CmsErrorCode } from "@cms/api-contract/schemas";

/**
 * The one place that turns a server error into words for the reader
 * (ADR-086 Decision 5): a Japanese account of what happened, what to do
 * next, and the machine code kept small at the end for support. The
 * server's English `message` never becomes the main sentence. Its `hint`
 * is shared with the CLI and written in English, so only a hint that
 * already contains Japanese replaces the table's default next step;
 * an English hint falls back to the Japanese default instead of
 * putting English on screen.
 * Keying the table by every code means a new server code fails the
 * typecheck here until somebody writes its Japanese wording.
 */
export const API_ERROR_DISPLAY: Record<
  CmsErrorCode,
  { readonly message: string; readonly hint: string }
> = {
  UNAUTHORIZED: {
    message: "認証が切れているか、ログインしていません。",
    hint: "再ログインしてください。",
  },
  AUTH_CONFIG_INVALID: {
    message: "サーバーの認証設定に問題があります。",
    hint: "時間をおいても解決しない場合は、管理者にお知らせください。",
  },
  FORBIDDEN: {
    message: "この操作を行う権限がありません。",
    hint: "権限のあるアカウントでログインし直してください。",
  },
  FORBIDDEN_FOR_CLI: {
    message: "この操作は Web 画面から行う必要があります。",
    hint: "Web 画面から操作してください。",
  },
  HOST_AUD_MISMATCH: {
    message: "アクセス先が想定と異なるため認証できませんでした。",
    hint: "正しいアドレスからアクセスし直してください。",
  },
  ORIGIN_MISMATCH: {
    message: "送信元の確認に失敗しました。",
    hint: "CMS の画面から操作し直してください。",
  },
  INCOMPATIBLE_API_VERSION: {
    message: "サーバーと画面のバージョンが合いません。",
    hint: "画面を再読み込みしても解決しない場合は、管理者にお知らせください。",
  },
  VALIDATION_ERROR: {
    message: "入力した内容に間違いがあります。",
    hint: "内容を確認して修正してください。",
  },
  INVALID_ARTICLE_ID: {
    message: "記事の指定が正しくありません。",
    hint: "記事一覧から開き直してください。",
  },
  UNSUPPORTED_MEDIA_TYPE: {
    message: "対応していないファイル形式です。",
    hint: "対応している形式のファイルを選んでください。",
  },
  PAYLOAD_TOO_LARGE: {
    message: "ファイルが大きすぎます。",
    hint: "小さいファイルにしてからお試しください。",
  },
  ASSET_CONFLICT: {
    message: "同じ内容のアップロードが競合しました。",
    hint: "ファイルを選び直してアップロードし直してください。",
  },
  ASSET_IN_USE: {
    message: "ほかの記事で参照されているため削除できません。",
    hint: "参照している記事の参照を外してから削除してください。",
  },
  ASSET_STORAGE_UNAVAILABLE: {
    message: "画像の保存先を利用できません。",
    hint: "しばらくしてからもう一度お試しください。",
  },
  NOT_FOUND: {
    message: "対象が見つかりませんでした。",
    hint: "一覧を再読み込みして、対象が残っているか確認してください。",
  },
  ARTICLE_ALREADY_EXISTS: {
    message: "同じ記事がすでにあります。",
    hint: "既存の記事を開くか、別の slug を指定してください。",
  },
  SLUG_ALREADY_USED: {
    message: "この slug はすでに使われています。",
    hint: "別の slug を指定してください。",
  },
  REVISION_CONFLICT: {
    message: "ほかの端末で更新されていました。",
    hint: "最新の内容を読み込み直してから、もう一度お試しください。",
  },
  NO_DRAFT: {
    message: "破棄できる下書きがありません。",
    hint: "公開されている内容だけが残っているか確認してください。",
  },
  NOT_PUBLISHED: {
    message: "この記事は公開されていません。",
    hint: "最新の状態を確認してください。",
  },
  NOT_ON_MAIN: {
    message: "この記事は main にありません。",
    hint: "下書きの破棄で扱ってください。",
  },
  MISSING_ASSETS: {
    message: "公開に必要な画像がアップロードされていません。",
    hint: "不足している画像をアップロードするか、参照を外してからもう一度お試しください。",
  },
  INVALID_FRONTMATTER: {
    message: "Frontmatter に不備があります。",
    hint: "指摘された項目を修正してください。",
  },
  INVALID_SETTINGS: {
    message: "保存されている設定に問題があります。",
    hint: "設定の内容を確認してください。",
  },
  NOT_IMPLEMENTED: {
    message: "この機能はまだ利用できません。",
    hint: "しばらくしてからもう一度お試しください。",
  },
  UPSTREAM_UNAVAILABLE: {
    message: "サーバーに一時的に接続できませんでした。",
    hint: "しばらくしてからもう一度お試しください。",
  },
  UPSTREAM_MISCONFIGURED: {
    message: "サーバーの設定に問題があります。",
    hint: "管理者にお知らせください。",
  },
  INTERNAL_ERROR: {
    message: "サーバーでエラーが発生しました。",
    hint: "しばらくしてからもう一度お試しください。",
  },
};

/** Shown when there was no usable server answer at all: the request never landed, or the reply was not the expected JSON (ADR-086 Decision 5). */
export const NETWORK_ERROR_MESSAGE =
  "通信できませんでした。電波の良い場所で、もう一度お試しください。";

/** Why a deploy can still be `unknown` after polling stops (ADR-083, ADR-086 Decision 5). */
export const DEPLOY_STATUS_UNKNOWN_REASON =
  "GitHub の実行を読み取れなかった（権限がないなど）か、10分で確定しなかった可能性があります。";

export interface ApiErrorDisplayInput {
  code?: string;
  hint?: string;
  /** HTTP status of a reply that carried no usable error body (e.g. a non-JSON 502). */
  status?: number;
}

/**
 * One server error as separate pieces, so the screen can render the code
 * small (ADR-086 Decision 5) instead of taking one flat string.
 */
export interface ApiErrorDisplayParts {
  readonly message: string;
  readonly nextStep?: string;
  readonly code?: string;
}

const JAPANESE_TEXT = /[぀-ヿ一-鿿]/;

function isCmsErrorCode(code: string | undefined): code is CmsErrorCode {
  return code !== undefined && (CMS_ERROR_CODES as readonly string[]).includes(code);
}

/**
 * The pieces of one parsed API error. A code the table does not know yet
 * still gets Japanese words plus the raw code, so a new server code
 * degrades visibly instead of showing the English message. A reply with
 * an HTTP status but no code (a non-JSON gateway error) is a server
 * failure, not a lost connection; only a failure with neither — the
 * request itself never landed — is the communication failure sentence.
 */
export function describeApiError(input: ApiErrorDisplayInput): ApiErrorDisplayParts {
  const { code, hint, status } = input;
  const trimmedHint = hint?.trim();
  const japaneseHint = trimmedHint && JAPANESE_TEXT.test(trimmedHint) ? trimmedHint : undefined;
  if (isCmsErrorCode(code)) {
    const entry = API_ERROR_DISPLAY[code];
    return { message: entry.message, nextStep: japaneseHint ?? entry.hint, code };
  }
  if (code) {
    return {
      message: "サーバーでエラーが発生しました。",
      nextStep: japaneseHint ?? "もう一度お試しください。",
      code,
    };
  }
  if (status !== undefined) {
    return {
      message: `サーバーでエラーが起きました（HTTP ${status}）。`,
      nextStep: "時間をおいてもう一度お試しください。",
    };
  }
  return { message: NETWORK_ERROR_MESSAGE };
}

/** Joins the pieces into the one flat sentence text-only places still need. */
export function formatApiErrorParts(parts: ApiErrorDisplayParts): string {
  const sentences = [parts.message, parts.nextStep].filter(Boolean).join(" ");
  return parts.code ? `${sentences}（${parts.code}）` : sentences;
}

/** The reader-facing sentence for one parsed API error, as flat text. */
export function formatApiErrorDisplay(input: ApiErrorDisplayInput): string {
  return formatApiErrorParts(describeApiError(input));
}

/**
 * Words for a thrown failure. An error carrying a parsed API body is
 * formatted from that body; an error that already speaks Japanese (the
 * scene-specific sentences built locally, upload refusals) is kept as
 * written; anything else — a dropped fetch, a browser's English network
 * error — becomes the communication failure sentence.
 */
export function describeThrownErrorParts(error: unknown): ApiErrorDisplayParts {
  if (error !== null && typeof error === "object") {
    const parsed = (error as { parsed?: unknown }).parsed;
    if (parsed !== null && typeof parsed === "object") {
      return describeApiError(parsed as ApiErrorDisplayInput);
    }
  }
  if (error instanceof Error) {
    if (JAPANESE_TEXT.test(error.message)) {
      return { message: error.message };
    }
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && isCmsErrorCode(code)) {
      const hint = (error as { hint?: unknown }).hint;
      return describeApiError({
        code,
        hint: typeof hint === "string" ? hint : undefined,
      });
    }
    return describeApiError({});
  }
  if (typeof error === "string" && JAPANESE_TEXT.test(error)) {
    return { message: error };
  }
  return describeApiError({});
}

export function describeThrownError(error: unknown): string {
  return formatApiErrorParts(describeThrownErrorParts(error));
}
