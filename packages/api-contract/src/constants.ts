export const CMS_API_VERSION = "1" as const;

export const CMS_API_VERSION_HEADER = "x-cms-api-version" as const;
export const CMS_CLIENT_API_VERSION_HEADER = "x-cms-client-api-version" as const;

export const CMS_ACTOR_TYPES = ["web", "cli"] as const;
export type CmsActorType = (typeof CMS_ACTOR_TYPES)[number];
