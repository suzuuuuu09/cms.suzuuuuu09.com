export const CMS_API_VERSION = "1" as const;

export const CMS_API_VERSION_HEADER = "x-cms-api-version" as const;
export const CMS_CLIENT_API_VERSION_HEADER = "x-cms-client-api-version" as const;
// The browser's SHA-256 (hex) of a streamed video body (ADR-080). The Worker
// never reads a video body into memory, so R2 checks this hash itself.
export const CMS_CONTENT_SHA256_HEADER = "x-cms-content-sha256" as const;

export const CMS_ACTOR_TYPES = ["web", "cli"] as const;
export type CmsActorType = (typeof CMS_ACTOR_TYPES)[number];
