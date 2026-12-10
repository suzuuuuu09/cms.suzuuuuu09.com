import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";

export const CMS_ERROR_CODES = [
  "UNAUTHORIZED",
  "AUTH_CONFIG_INVALID",
  "FORBIDDEN",
  "FORBIDDEN_FOR_CLI",
  "HOST_AUD_MISMATCH",
  "ORIGIN_MISMATCH",
  "INCOMPATIBLE_API_VERSION",
  "VALIDATION_ERROR",
  "INVALID_ARTICLE_ID",
  // Asset uploads (ADR-068): the body or its key cannot be accepted as sent.
  "UNSUPPORTED_MEDIA_TYPE",
  "PAYLOAD_TOO_LARGE",
  "ASSET_CONFLICT",
  // Deleting an asset still referenced by a current article (ADR-072).
  "ASSET_IN_USE",
  // The private bucket binding or the R2 write reservation is unavailable.
  "ASSET_STORAGE_UNAVAILABLE",
  "NOT_FOUND",
  "ARTICLE_ALREADY_EXISTS",
  "SLUG_ALREADY_USED",
  "REVISION_CONFLICT",
  // Discarding needs a draft; the article only exists on main.
  "NO_DRAFT",
  // Unpublishing needs an article published on main (ADR-082).
  "NOT_PUBLISHED",
  // Deleting needs an article on main; a draft-only article is discarded instead (ADR-082).
  "NOT_ON_MAIN",
  // Publishing references an asset stored in neither bucket (ADR-083).
  "MISSING_ASSETS",
  "INVALID_FRONTMATTER",
  // Stored settings cannot be parsed or use an unsupported schema version (ADR-073).
  "INVALID_SETTINGS",
  "NOT_IMPLEMENTED",
  // Retrying later can succeed: GitHub was down, rate-limited, or kept refusing an unchanged ref.
  "UPSTREAM_UNAVAILABLE",
  // Retrying cannot succeed until the deployment is fixed: bad key, missing permission, wrong repository.
  "UPSTREAM_MISCONFIGURED",
  "INTERNAL_ERROR",
] as const;

export type CmsErrorCode = (typeof CMS_ERROR_CODES)[number];

export const cmsErrorCodeSchema = z.enum(CMS_ERROR_CODES);

export const apiErrorPayloadSchema = z.object({
  code: cmsErrorCodeSchema,
  message: z.string(),
  hint: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export const apiErrorSchema = z.object({
  error: apiErrorPayloadSchema,
});

export type ApiErrorBody = z.infer<typeof apiErrorSchema>;

export function createApiErrorBody(
  code: CmsErrorCode,
  message: string,
  hint?: string,
  details?: Record<string, unknown>,
): ApiErrorBody {
  return {
    error: {
      code,
      message,
      ...(hint !== undefined ? { hint } : {}),
      ...(details !== undefined ? { details } : {}),
    },
  };
}

export class CmsApiHttpError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: CmsErrorCode;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: ContentfulStatusCode,
    code: CmsErrorCode,
    message: string,
    options?: {
      hint?: string;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CmsApiHttpError";
    this.status = status;
    this.code = code;
    this.hint = options?.hint;
    this.details = options?.details;
  }

  toBody(): ApiErrorBody {
    return createApiErrorBody(this.code, this.message, this.hint, this.details);
  }
}
