import { z } from "zod";

// Settings synced between devices (ADR-066, ADR-073). Only these fields are
// stored; credentials never belong here.

export const SETTINGS_SCHEMA_VERSION = 1 as const;
export const SETTINGS_BRANCH_REF = "refs/heads/cms/settings" as const;
export const SETTINGS_FILE_PATH = "settings.json" as const;

export const cmsSettingsSchema = z
  .object({
    schemaVersion: z.literal(SETTINGS_SCHEMA_VERSION),
    image: z
      .object({
        format: z.literal("webp"),
        quality: z.number().int().min(1).max(100),
        maxLongEdgePx: z.number().int().min(100).max(4096),
        allowLargerOutput: z.boolean(),
      })
      .strict(),
    video: z
      .object({
        format: z.literal("mp4"),
        videoBitrateKbps: z.number().int().min(200).max(20000),
        audioBitrateKbps: z.number().int().min(16).max(320),
        maxEdgePx: z.number().int().min(160).max(3840),
        maxFps: z.number().int().min(1).max(120),
      })
      .strict(),
    // `rules` keys are rule names, so it stays a record; only the wrapper is strict.
    textlint: z
      .object({
        rules: z.record(z.string(), z.union([z.boolean(), z.record(z.string(), z.unknown())])),
      })
      .strict(),
  })
  .strict();
export type CmsSettings = z.infer<typeof cmsSettingsSchema>;

export const DEFAULT_CMS_SETTINGS: CmsSettings = {
  schemaVersion: SETTINGS_SCHEMA_VERSION,
  image: {
    format: "webp",
    quality: 75,
    maxLongEdgePx: 1200,
    allowLargerOutput: true,
  },
  video: {
    format: "mp4",
    videoBitrateKbps: 2000,
    audioBitrateKbps: 32,
    maxEdgePx: 1200,
    maxFps: 60,
  },
  textlint: {
    rules: {},
  },
};

/** Deep copy so callers cannot mutate the shared default. */
export function defaultCmsSettings(): CmsSettings {
  return JSON.parse(JSON.stringify(DEFAULT_CMS_SETTINGS)) as CmsSettings;
}

export const settingsDocumentSchema = z.object({
  revision: z.string().nullable(),
  settings: cmsSettingsSchema,
});
export type SettingsDocument = z.infer<typeof settingsDocumentSchema>;

export const updateSettingsInputSchema = z.object({
  revision: z.string().nullable(),
  settings: cmsSettingsSchema,
});
export type UpdateSettingsInput = z.infer<typeof updateSettingsInputSchema>;
