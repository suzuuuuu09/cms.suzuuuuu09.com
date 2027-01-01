import { describe, expect, it } from "vite-plus/test";
import {
  cmsSettingsSchema,
  DEFAULT_CMS_SETTINGS,
  defaultCmsSettings,
  SETTINGS_BRANCH_REF,
  SETTINGS_FILE_PATH,
  SETTINGS_SCHEMA_VERSION,
  settingsDocumentSchema,
  updateSettingsInputSchema,
  textlintConfigOverride,
} from "../src/settings";

function withImage(patch: Record<string, unknown>) {
  return { ...defaultCmsSettings(), image: { ...defaultCmsSettings().image, ...patch } };
}

function withVideo(patch: Record<string, unknown>) {
  return { ...defaultCmsSettings(), video: { ...defaultCmsSettings().video, ...patch } };
}

describe("cmsSettingsSchema", () => {
  it("accepts only plain single-line phrases to leave out of the warnings", () => {
    const accepts = (allow: unknown) =>
      cmsSettingsSchema.safeParse({ ...defaultCmsSettings(), textlint: { rules: {}, allow } })
        .success;

    expect(accepts(["可もなく不可もなく", "a", "and/or"])).toBe(true);
    for (const phrase of ["", " ", "/(/", " 前の空白", "後の空白 ", "改\n行", 1]) {
      expect(accepts([phrase]), JSON.stringify(phrase)).toBe(false);
    }
  });

  it("exposes the branch, file, and schema version constants", () => {
    expect(SETTINGS_SCHEMA_VERSION).toBe(1);
    expect(SETTINGS_BRANCH_REF).toBe("refs/heads/cms/settings");
    expect(SETTINGS_FILE_PATH).toBe("settings.json");
  });

  it("defaults to ADR-041 values and returns a deep copy", () => {
    expect(DEFAULT_CMS_SETTINGS).toEqual({
      schemaVersion: 1,
      image: { format: "webp", quality: 75, maxLongEdgePx: 1200, allowLargerOutput: true },
      video: {
        format: "mp4",
        videoBitrateKbps: 2000,
        audioBitrateKbps: 32,
        maxEdgePx: 1200,
        maxFps: 60,
      },
      textlint: { rules: {} },
    });
    expect(cmsSettingsSchema.safeParse(DEFAULT_CMS_SETTINGS).success).toBe(true);

    const copy = defaultCmsSettings();
    copy.image.quality = 10;
    copy.textlint.rules["no-dead-link"] = { mode: "strict" };
    expect(DEFAULT_CMS_SETTINGS.image.quality).toBe(75);
    expect(DEFAULT_CMS_SETTINGS.textlint.rules).toEqual({});
    expect(defaultCmsSettings()).toEqual(DEFAULT_CMS_SETTINGS);
  });

  it("accepts boundary values and rejects values just outside them", () => {
    const cases: Array<[unknown, boolean]> = [
      [withImage({ quality: 0 }), false],
      [withImage({ quality: 1 }), true],
      [withImage({ quality: 100 }), true],
      [withImage({ quality: 101 }), false],
      [withImage({ quality: 75.5 }), false],
      [withImage({ maxLongEdgePx: 99 }), false],
      [withImage({ maxLongEdgePx: 100 }), true],
      [withImage({ maxLongEdgePx: 4096 }), true],
      [withImage({ maxLongEdgePx: 4097 }), false],
      [withImage({ format: "png" }), false],
      [withImage({ allowLargerOutput: "yes" }), false],
      [withVideo({ format: "webm" }), false],
      [withVideo({ videoBitrateKbps: 199 }), false],
      [withVideo({ videoBitrateKbps: 200 }), true],
      [withVideo({ videoBitrateKbps: 20000 }), true],
      [withVideo({ videoBitrateKbps: 20001 }), false],
      [withVideo({ audioBitrateKbps: 15 }), false],
      [withVideo({ audioBitrateKbps: 16 }), true],
      [withVideo({ audioBitrateKbps: 320 }), true],
      [withVideo({ audioBitrateKbps: 321 }), false],
      [withVideo({ maxEdgePx: 159 }), false],
      [withVideo({ maxEdgePx: 160 }), true],
      [withVideo({ maxEdgePx: 3840 }), true],
      [withVideo({ maxEdgePx: 3841 }), false],
      [withVideo({ maxFps: 0 }), false],
      [withVideo({ maxFps: 1 }), true],
      [withVideo({ maxFps: 120 }), true],
      [withVideo({ maxFps: 121 }), false],
    ];
    for (const [value, expected] of cases) {
      expect(cmsSettingsSchema.safeParse(value).success, JSON.stringify(value)).toBe(expected);
    }
  });

  it("rejects an unsupported schemaVersion", () => {
    expect(cmsSettingsSchema.safeParse({ ...defaultCmsSettings(), schemaVersion: 2 }).success).toBe(
      false,
    );
    expect(cmsSettingsSchema.safeParse({ ...defaultCmsSettings(), schemaVersion: 0 }).success).toBe(
      false,
    );
    expect(
      cmsSettingsSchema.safeParse({ ...defaultCmsSettings(), schemaVersion: "1" }).success,
    ).toBe(false);
  });

  it("rejects unknown keys at the top level and in image, video, and textlint", () => {
    const unknownKeyCases: unknown[] = [
      { ...defaultCmsSettings(), unknownKey: true },
      withImage({ unknownKey: true }),
      withVideo({ unknownKey: true }),
      { ...defaultCmsSettings(), textlint: { rules: {}, unknownKey: true } },
    ];
    for (const value of unknownKeyCases) {
      expect(cmsSettingsSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it("accepts textlint rules as booleans or option records only", () => {
    const ok = defaultCmsSettings();
    ok.textlint.rules = {
      "ja-no-abusage": true,
      "preset-ai-words-ja": false,
      "preset-ja-technical-writing": { "max-kanji-continuous-len": { max: 10 } },
    };
    expect(cmsSettingsSchema.safeParse(ok).success).toBe(true);

    const bad = defaultCmsSettings();
    bad.textlint.rules = { "ja-no-abusage": "strict" } as never;
    expect(cmsSettingsSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects textlint rule names outside the bundled defaults", () => {
    const cases: Array<Record<string, boolean>> = [
      { "unknown-rule": true },
      { "ja-no-mixed-period": false },
    ];
    for (const rules of cases) {
      const settings = defaultCmsSettings();
      settings.textlint.rules = rules;
      const parsed = cmsSettingsSchema.safeParse(settings);
      expect(parsed.success, JSON.stringify(rules)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["textlint", "rules", Object.keys(rules)[0]]);
      }
    }
  });

  it("rejects unknown subrules and non-boolean/non-object subrule values in presets", () => {
    for (const rules of [
      { "preset-japanese": { "made-up-rule": false } },
      { "preset-japanese": { "max-ten": "false" } },
      { "preset-japanese": { "max-ten": 42 } },
      { "preset-japanese": { "max-ten": ["max"] } },
    ]) {
      const settings = defaultCmsSettings();
      settings.textlint.rules = rules as never;
      expect(cmsSettingsSchema.safeParse(settings).success, JSON.stringify(rules)).toBe(false);
    }

    const ok = defaultCmsSettings();
    ok.textlint.rules = { "preset-japanese": { "max-ten": { max: 5 }, "no-nfd": false } };
    expect(cmsSettingsSchema.safeParse(ok).success).toBe(true);
  });

  it("rejects options whose type differs from the initial settings", () => {
    for (const rules of [
      { "preset-ja-technical-writing": { "max-kanji-continuous-len": { max: "8" } } },
      { "preset-ja-technical-writing": { "ja-no-successive-word": { allow: "〜" } } },
      { "preset-ja-technical-writing": { "ja-no-successive-word": { allow: [1] } } },
    ]) {
      const settings = defaultCmsSettings();
      settings.textlint.rules = rules as never;
      expect(cmsSettingsSchema.safeParse(settings).success, JSON.stringify(rules)).toBe(false);
    }
  });

  it("accepts options the initial settings do not set, whatever their type", () => {
    const settings = defaultCmsSettings();
    settings.textlint.rules = {
      "preset-ja-technical-writing": {
        "max-kanji-continuous-len": { max: 10, unknownOption: "anything" },
      },
    };
    expect(cmsSettingsSchema.safeParse(settings).success).toBe(true);
  });

  it("validates document and update inputs including a null revision", () => {
    expect(
      settingsDocumentSchema.safeParse({ revision: null, settings: defaultCmsSettings() }).success,
    ).toBe(true);
    expect(
      updateSettingsInputSchema.safeParse({ revision: null, settings: defaultCmsSettings() })
        .success,
    ).toBe(true);
    expect(
      updateSettingsInputSchema.safeParse({ revision: "abc", settings: defaultCmsSettings() })
        .success,
    ).toBe(true);
    expect(updateSettingsInputSchema.safeParse({ settings: defaultCmsSettings() }).success).toBe(
      false,
    );
  });
});

describe("textlintConfigOverride", () => {
  it("applies a boolean for a whole preset to each of its subrules", () => {
    const override = textlintConfigOverride({
      rules: { "preset-ai-words-ja": false, prh: false, "preset-japanese": { "max-ten": true } },
      allow: [],
    });

    expect(override?.rules).toEqual({
      "preset-ai-words-ja": { "no-ai-words": false, "no-short-topic-comma": false },
      prh: false,
      "preset-japanese": { "max-ten": true },
    });
  });

  it("passes an unknown rule through, even one named like an object method", () => {
    const rules = { constructor: false };

    expect(textlintConfigOverride({ rules, allow: [] })?.rules).toEqual(rules);
  });
});
