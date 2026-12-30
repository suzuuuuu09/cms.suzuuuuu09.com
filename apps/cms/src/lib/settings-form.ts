import {
  type CmsSettings,
  cmsSettingsSchema,
  type SettingsDocument,
  settingsDocumentSchema,
  textlintRulesSchema,
} from "@cms/api-contract/schemas";
import type { ZodIssue } from "zod";

export interface ImageForm {
  quality: string;
  maxLongEdgePx: string;
  allowLargerOutput: boolean;
}

export interface VideoForm {
  videoBitrateKbps: string;
  audioBitrateKbps: string;
  maxEdgePx: string;
  maxFps: string;
}

type ImageField = "quality" | "maxLongEdgePx" | "allowLargerOutput";
type VideoField = "videoBitrateKbps" | "audioBitrateKbps" | "maxEdgePx" | "maxFps";
type TextlintField = "textlintAllow" | "textlintRules";
type Field = ImageField | VideoField | TextlintField;
export type FieldErrors = Partial<Record<Field, string>>;

const FIELD_MESSAGES: Record<Field, string> = {
  quality: "画質は1〜100の整数で入力してください。",
  maxLongEdgePx: "長辺の上限は100〜4096の整数で入力してください。",
  allowLargerOutput: "設定に問題があります。",
  videoBitrateKbps: "映像ビットレートは200〜20000の整数で入力してください。",
  audioBitrateKbps: "音声ビットレートは16〜320の整数で入力してください。",
  maxEdgePx: "幅・高さの上限は160〜3840の整数で入力してください。",
  maxFps: "最大fpsは1〜120の整数で入力してください。",
  textlintAllow: "「/」で始まる語句は除外できません。",
  textlintRules:
    "textlintのルールは「ルール名: true / false またはオプションのオブジェクト」のJSONで入力してください。空の{}は初期設定のままです。",
};

const FIELD_LABELS: Record<Field, string> = {
  quality: "画質",
  maxLongEdgePx: "長辺の上限",
  allowLargerOutput: "元より大きい変換後を送る",
  videoBitrateKbps: "映像ビットレート",
  audioBitrateKbps: "音声ビットレート",
  maxEdgePx: "幅・高さの上限",
  maxFps: "最大fps",
  textlintAllow: "校正から除外する語句",
  textlintRules: "textlintのルール",
};

const IMAGE_FIELDS: ImageField[] = ["quality", "maxLongEdgePx", "allowLargerOutput"];
const VIDEO_FIELDS: VideoField[] = ["videoBitrateKbps", "audioBitrateKbps", "maxEdgePx", "maxFps"];

export function formFromImage(image: CmsSettings["image"]): ImageForm {
  return {
    quality: String(image.quality),
    maxLongEdgePx: String(image.maxLongEdgePx),
    allowLargerOutput: image.allowLargerOutput,
  };
}

export function imageFromForm(form: ImageForm, base: CmsSettings["image"]): CmsSettings["image"] {
  return {
    ...base,
    quality: Number(form.quality),
    maxLongEdgePx: Number(form.maxLongEdgePx),
    allowLargerOutput: form.allowLargerOutput,
  };
}

export function formFromVideo(video: CmsSettings["video"]): VideoForm {
  return {
    videoBitrateKbps: String(video.videoBitrateKbps),
    audioBitrateKbps: String(video.audioBitrateKbps),
    maxEdgePx: String(video.maxEdgePx),
    maxFps: String(video.maxFps),
  };
}

export function videoFromForm(form: VideoForm, base: CmsSettings["video"]): CmsSettings["video"] {
  return {
    ...base,
    videoBitrateKbps: Number(form.videoBitrateKbps),
    audioBitrateKbps: Number(form.audioBitrateKbps),
    maxEdgePx: Number(form.maxEdgePx),
    maxFps: Number(form.maxFps),
  };
}

export function textlintAllowTextFrom(allow: CmsSettings["textlint"]["allow"] = []): string {
  return allow.join("\n");
}

export function textlintAllowFrom(text: string): string[] {
  const phrases = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return [...new Set(phrases)];
}

export function textlintRulesTextFrom(rules: CmsSettings["textlint"]["rules"]): string {
  return JSON.stringify(rules, null, 2);
}

type TextlintRulesParseResult =
  | { rules: CmsSettings["textlint"]["rules"]; error: null }
  | { rules: null; error: string };

// Field errors are built from the shared schema's issues (their params
// name the kind of violation), so the dialog and the server reject exactly
// the same overrides (ADR-073).
function textlintIssueMessage(issue: ZodIssue): string {
  const params = (issue as ZodIssue & { params?: Record<string, unknown> }).params;
  switch (params?.kind) {
    case "unknownRule":
      return `初期設定にないルール・プリセット名です: ${String(params.name)}。バンドルにないルールは追加できません。`;
    case "unknownPresetSubrule":
      return `プリセット「${String(params.preset)}」にないサブルール名です: ${String(params.subrule)}。`;
    case "invalidPresetSubruleValue":
      return `プリセット「${String(params.preset)}」のサブルール「${String(params.subrule)}」はtrue / falseまたはオプションのオブジェクトで指定してください。`;
    case "invalidOptionType":
      return `「${String(params.rule)}」のオプション「${String(params.option)}」は初期設定と同じ型（${String(params.expected)}）で指定してください。`;
    default:
      return FIELD_MESSAGES.textlintRules;
  }
}

// Parses the textarea before a candidate is built, so a bad override is
// reported against the textlint field instead of failing the whole schema.
export function parseTextlintRules(text: string): TextlintRulesParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { rules: null, error: "textlintのルールはJSONとして読み取れませんでした。" };
  }

  const checked = textlintRulesSchema.safeParse(parsed);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    return {
      rules: null,
      error: issue ? textlintIssueMessage(issue) : FIELD_MESSAGES.textlintRules,
    };
  }

  return { rules: checked.data, error: null };
}

export function validateSettings(
  settings: CmsSettings,
): { settings: CmsSettings; errors: null } | { settings: null; errors: FieldErrors } {
  const parsed = cmsSettingsSchema.safeParse(settings);
  if (parsed.success) {
    return { settings: parsed.data, errors: null };
  }
  const errors: FieldErrors = {};
  for (const issue of parsed.error.issues) {
    // Textlint issues sit at ["textlint", "rules", ...], so path[1] alone
    // would not name a form field; their message comes from the issue too.
    if (issue.path[0] === "textlint" && issue.path[1] === "allow") {
      errors.textlintAllow = FIELD_MESSAGES.textlintAllow;
      continue;
    }
    if (issue.path[0] === "textlint") {
      errors.textlintRules ??= textlintIssueMessage(issue);
      continue;
    }
    const field = issue.path[1];
    if (typeof field === "string" && field in FIELD_MESSAGES) {
      errors[field as Field] = FIELD_MESSAGES[field as Field];
    }
  }
  if (Object.keys(errors).length === 0) {
    errors.quality = FIELD_MESSAGES.quality;
  }
  return { settings: null, errors };
}

export function latestFromDetails(
  details: Record<string, unknown> | undefined,
): SettingsDocument | null {
  const parsed = settingsDocumentSchema.safeParse(details?.latest);
  return parsed.success ? parsed.data : null;
}

export function imageDiffLines(latest: CmsSettings["image"], mine: CmsSettings["image"]): string[] {
  return IMAGE_FIELDS.filter((field) => latest[field] !== mine[field]).map(
    (field) =>
      `${FIELD_LABELS[field]}: 最新 ${String(latest[field])} / 自分 ${String(mine[field])}`,
  );
}

export function videoDiffLines(latest: CmsSettings["video"], mine: CmsSettings["video"]): string[] {
  return VIDEO_FIELDS.filter((field) => latest[field] !== mine[field]).map(
    (field) =>
      `${FIELD_LABELS[field]}: 最新 ${String(latest[field])} / 自分 ${String(mine[field])}`,
  );
}

export function textlintAllowDiffLines(
  latest: CmsSettings["textlint"]["allow"] = [],
  mine: string[],
): string[] {
  if (JSON.stringify(latest) === JSON.stringify(mine)) {
    return [];
  }
  const label = (phrases: string[]) => phrases.join("、") || "なし";
  return [`${FIELD_LABELS.textlintAllow}: 最新 ${label(latest)} / 自分 ${label(mine)}`];
}

export function textlintDiffLines(
  latest: CmsSettings["textlint"]["rules"],
  mine: CmsSettings["textlint"]["rules"] | null,
): string[] {
  // An unreadable textarea (mid-edit or invalid) must not look like "no
  // difference": say comparison is impossible instead of dropping the line.
  if (!mine) {
    return [`${FIELD_LABELS.textlintRules}: 入力が不正なため比較できません`];
  }
  if (JSON.stringify(latest) === JSON.stringify(mine)) {
    return [];
  }
  // Compact JSON keeps the whole override on the single diff line.
  return [
    `${FIELD_LABELS.textlintRules}: 最新 ${JSON.stringify(latest)} / 自分 ${JSON.stringify(mine)}`,
  ];
}
