import { z } from "zod";
import textlintPresetsJson from "./textlint/textlint-presets.json";
import textlintrcJson from "./textlint/textlintrc.json";

// Settings synced between devices (ADR-066, ADR-073). Only these fields are
// stored; credentials never belong here.

/**
 * The bundled textlint defaults (ADR-044), shared by the settings schema,
 * the settings dialog, and the worker generation so the three cannot drift.
 * Only these top-level rule/preset keys can be overridden; anything else is
 * not in the generated worker and would be silently ignored there.
 */
export const TEXTLINT_INITIAL_RULES = textlintrcJson.rules as unknown as Record<
  string,
  boolean | Record<string, unknown>
>;

/**
 * Subrules bundled in each preset of the initial settings, generated from
 * the installed preset packages by scripts/generate-textlint-presets.mjs.
 */
export const TEXTLINT_PRESET_SUBRULES = textlintPresetsJson as unknown as Record<
  string,
  readonly string[]
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectedTypeLabel(initial: unknown): string {
  if (Array.isArray(initial)) {
    return initial.length > 0 && initial.every((item) => typeof item === "string")
      ? "string[]"
      : "array";
  }
  if (initial === null) {
    return "null";
  }
  return typeof initial; // "object" covers records here.
}

// Only the type shape of an option the initial settings already set is
// checked (a string where the default is a number, say). Options the
// initial settings do not set have no per-rule schema to check against, so
// their types are intentionally left alone.
function matchesInitialOptionType(value: unknown, initial: unknown): boolean {
  if (Array.isArray(initial)) {
    if (!Array.isArray(value)) {
      return false;
    }
    const template = initial[0];
    return (
      template === undefined || value.every((item) => matchesInitialOptionType(item, template))
    );
  }
  if (initial === null) {
    return value === null;
  }
  if (typeof initial === "object") {
    return isRecord(value);
  }
  return typeof value === typeof initial;
}

function checkOptionsAgainstInitial(
  overrideOptions: Record<string, unknown>,
  initialOptions: Record<string, unknown>,
  path: readonly string[],
  ctx: z.RefinementCtx,
): void {
  for (const [option, value] of Object.entries(overrideOptions)) {
    if (!Object.hasOwn(initialOptions, option)) {
      continue;
    }
    const initial = initialOptions[option];
    if (matchesInitialOptionType(value, initial)) {
      continue;
    }
    const expected = expectedTypeLabel(initial);
    ctx.addIssue({
      code: "custom",
      path: [...path, option],
      message: `Option "${option}" of "${path.join("/")}" must be ${expected}.`,
      params: { kind: "invalidOptionType", option, rule: path.join("/"), expected },
    });
  }
}

// The record shape alone would store a made-up subrule or a mistyped option
// and let the worker silently ignore it, so the bundled names and the types
// of options the initial settings set are enforced here on the server too:
// a direct PUT /api/settings cannot bypass what the dialog checks.
function validateTextlintRules(
  rules: Record<string, boolean | Record<string, unknown>>,
  ctx: z.RefinementCtx,
): void {
  for (const [ruleId, value] of Object.entries(rules)) {
    if (!Object.hasOwn(TEXTLINT_INITIAL_RULES, ruleId)) {
      ctx.addIssue({
        code: "custom",
        path: [ruleId],
        message: `Unknown textlint rule or preset: ${ruleId}`,
        params: { kind: "unknownRule", name: ruleId },
      });
      continue;
    }
    if (!isRecord(value)) {
      continue;
    }
    const initial = TEXTLINT_INITIAL_RULES[ruleId];
    const presetSubrules = TEXTLINT_PRESET_SUBRULES[ruleId];
    if (!presetSubrules) {
      if (isRecord(initial)) {
        checkOptionsAgainstInitial(value, initial, [ruleId], ctx);
      }
      continue;
    }
    for (const [subrule, subruleValue] of Object.entries(value)) {
      if (!presetSubrules.includes(subrule)) {
        ctx.addIssue({
          code: "custom",
          path: [ruleId, subrule],
          message: `Unknown subrule "${subrule}" in preset "${ruleId}".`,
          params: { kind: "unknownPresetSubrule", preset: ruleId, subrule },
        });
        continue;
      }
      if (typeof subruleValue !== "boolean" && !isRecord(subruleValue)) {
        ctx.addIssue({
          code: "custom",
          path: [ruleId, subrule],
          message: `Subrule "${subrule}" in preset "${ruleId}" must be a boolean or an options object.`,
          params: { kind: "invalidPresetSubruleValue", preset: ruleId, subrule },
        });
        continue;
      }
      const initialSubrule =
        isRecord(initial) && Object.hasOwn(initial, subrule) ? initial[subrule] : undefined;
      if (isRecord(subruleValue) && isRecord(initialSubrule)) {
        checkOptionsAgainstInitial(subruleValue, initialSubrule, [ruleId, subrule], ctx);
      }
    }
  }
}

const textlintRulesRecordSchema = z.record(
  z.string(),
  z.union([z.boolean(), z.record(z.string(), z.unknown())]),
);
export const textlintRulesSchema = textlintRulesRecordSchema.superRefine(validateTextlintRules);

// The allowlist filter reads "/.../" as a regular expression, and a broken one
// stops every rule, so only plain single-line phrases are accepted.
export const textlintAllowSchema = z.array(z.string().regex(/^(?![/\s]).*\S$/));

/**
 * The config layered over the generated worker's defaults, or null when there
 * is nothing to override. Overriding a filter replaces its options, so the
 * bundled patterns are repeated here.
 */
export function textlintConfigOverride({ rules, allow = [] }: CmsSettings["textlint"]) {
  if (Object.keys(rules).length === 0 && allow.length === 0) {
    return null;
  }

  return {
    rules,
    ...(allow.length > 0
      ? {
          filters: {
            allowlist: { allow: [...textlintrcJson.filters.allowlist.allow, ...allow] },
          },
        }
      : {}),
  };
}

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
    // The record itself is refined against the bundled defaults above.
    textlint: z
      .object({
        rules: textlintRulesSchema,
        // Optional: settings saved before ADR-119 do not have it.
        allow: textlintAllowSchema.optional(),
      })
      .strict(),
  })
  .strict();
export type CmsSettings = z.infer<typeof cmsSettingsSchema>;

const { schemaVersion, image, textlint } = cmsSettingsSchema.shape;

/**
 * What an installed CLI reads (ADR-121). It can be older than the server, so
 * unknown items and other blocks are ignored; an incompatible change raises
 * `schemaVersion`. Rule names stay unchecked because the server validated them
 * and the worker skips the ones it does not bundle.
 */
export const imageSettingsReadSchema = z.object({ schemaVersion, image: image.strip() });
export const textlintSettingsReadSchema = z.object({
  schemaVersion,
  textlint: textlint.extend({ rules: textlintRulesRecordSchema }).strip(),
});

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
