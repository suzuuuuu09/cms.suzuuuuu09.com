import type { CmsRpcClient } from "@cms/api-contract/client";
import {
  type CmsSettings,
  DEFAULT_CMS_SETTINGS,
  type SettingsDocument,
  settingsDocumentSchema,
  TEXTLINT_INITIAL_RULES,
} from "@cms/api-contract/schemas";
import { Check, Settings } from "lucide-react";
import { type FormEvent, type MouseEvent, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  DIALOG_BODY_CLASS,
  DIALOG_FOOTER_CLASS,
  DIALOG_FRAME_CLASS,
  DIALOG_TITLE_CLASS,
  FIELD_CLASS,
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
  FIELD_LABEL_CLASS,
} from "@/components/ui/styles";
import { cn } from "@/lib/utils";
import {
  type FieldErrors,
  formFromImage,
  formFromVideo,
  type ImageForm,
  imageDiffLines,
  imageFromForm,
  latestFromDetails,
  parseTextlintRules,
  textlintAllowDiffLines,
  textlintAllowFrom,
  textlintAllowTextFrom,
  textlintDiffLines,
  textlintRulesTextFrom,
  type VideoForm,
  validateSettings,
  videoDiffLines,
  videoFromForm,
} from "@/lib/settings-form";
import { ApiErrorText } from "@/components/api-error-text";
import { describeApiError, type ApiErrorDisplayParts } from "@/lib/api-error-display";
import { parseApiErrorResponse } from "@/lib/sync-polling";

// The initial rules never change at runtime, so the read-only display in
// the textlint field stringifies them once here.
const INITIAL_TEXTLINT_RULES_JSON = JSON.stringify(TEXTLINT_INITIAL_RULES, null, 2);

// Order and labels for the summary above the save buttons, matching the
// field order on screen so the first entry is the first error to fix.
const ERROR_FIELD_LABELS: ReadonlyArray<readonly [keyof FieldErrors, string]> = [
  ["quality", "画質"],
  ["maxLongEdgePx", "長辺の上限"],
  ["allowLargerOutput", "元より大きくなっても変換後を送る"],
  ["videoBitrateKbps", "映像ビットレート"],
  ["audioBitrateKbps", "音声ビットレート"],
  ["maxEdgePx", "幅・高さの上限"],
  ["maxFps", "最大fps"],
  ["textlintAllow", "校正から除外する語句"],
  ["textlintRules", "textlintのルール"],
];

/** A load failure: the shared error pieces plus the sentence that follows them. */
interface LoadError {
  parts: ApiErrorDisplayParts;
  suffix: string;
}

/** A save failure from the server (pieces) or already a finished Japanese sentence. */
type SaveError = { kind: "api"; parts: ApiErrorDisplayParts } | { kind: "text"; text: string };

interface SettingsDialogProps {
  client: CmsRpcClient;
  /** Called with the settings now in effect: on load, on save, on adopting the latest. */
  onSettingsChange?: (document: SettingsDocument) => void;
}

export function SettingsDialog({ client, onSettingsChange }: SettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const conflictRef = useRef<HTMLDivElement>(null);
  const uid = useId().replace(/:/g, "");
  const qualityId = `${uid}-quality`;
  const maxLongEdgeId = `${uid}-max-long-edge`;
  const allowLargerId = `${uid}-allow-larger-output`;
  const videoBitrateId = `${uid}-video-bitrate`;
  const audioBitrateId = `${uid}-audio-bitrate`;
  const maxEdgeId = `${uid}-max-edge`;
  const maxFpsId = `${uid}-max-fps`;
  const textlintAllowId = `${uid}-textlint-allow`;
  const textlintRulesId = `${uid}-textlint-rules`;

  const [loaded, setLoaded] = useState<SettingsDocument | null>(null);
  const [form, setForm] = useState<ImageForm>(() => formFromImage(DEFAULT_CMS_SETTINGS.image));
  const [videoForm, setVideoForm] = useState<VideoForm>(() =>
    formFromVideo(DEFAULT_CMS_SETTINGS.video),
  );
  const [textlintAllowText, setTextlintAllowText] = useState(() =>
    textlintAllowTextFrom(DEFAULT_CMS_SETTINGS.textlint.allow),
  );
  const [textlintRulesText, setTextlintRulesText] = useState(() =>
    textlintRulesTextFrom(DEFAULT_CMS_SETTINGS.textlint.rules),
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [saveError, setSaveError] = useState<SaveError | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [conflict, setConflict] = useState<SettingsDocument | null>(null);
  const [saved, setSaved] = useState(false);

  const load = async () => {
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setFieldErrors({});
    setConflict(null);
    setSaved(false);
    try {
      const res = await client.api.settings.$get();
      if (!res.ok) {
        const error = await parseApiErrorResponse(res);
        setLoaded(null);
        setLoadError({
          parts: describeApiError(error),
          suffix: " 初期値では上書きしません。",
        });
        return;
      }
      const document = (await res.json()).data;
      const parsed = settingsDocumentSchema.safeParse(document);
      if (!parsed.success) {
        setLoaded(null);
        setLoadError({
          parts: { message: "保存された設定に問題があります。" },
          suffix: " 初期値では上書きしません。",
        });
        return;
      }
      setLoaded(parsed.data);
      setForm(formFromImage(parsed.data.settings.image));
      setVideoForm(formFromVideo(parsed.data.settings.video));
      setTextlintAllowText(textlintAllowTextFrom(parsed.data.settings.textlint.allow));
      setTextlintRulesText(textlintRulesTextFrom(parsed.data.settings.textlint.rules));
      onSettingsChange?.(parsed.data);
    } catch {
      setLoaded(null);
      setLoadError({
        parts: describeApiError({}),
        suffix: "「再試行」を押してください。初期値では上書きしません。",
      });
    } finally {
      setLoading(false);
    }
  };

  const open = (event: MouseEvent<HTMLButtonElement>) => {
    openerRef.current = event.currentTarget;
    dialogRef.current?.showModal();
    headingRef.current?.focus();
    // Every field is disabled until the settings load, so showModal() focused
    // the first control that was not, far down the form, and scrolled to it.
    bodyRef.current?.scrollTo({ top: 0 });
    void load();
  };

  const buildCandidate = (
    base: CmsSettings,
    textlintRules: CmsSettings["textlint"]["rules"],
  ): CmsSettings => {
    const allow = textlintAllowFrom(textlintAllowText);

    // The form supplies image, video and the parsed textlint override; the
    // base only carries the fixed formats and schema version through.
    return {
      ...base,
      image: imageFromForm(form, base.image),
      video: videoFromForm(videoForm, base.video),
      // An empty list is left out so a CLI from before ADR-119 still reads it.
      textlint: { rules: textlintRules, ...(allow.length > 0 ? { allow } : {}) },
    };
  };

  const saveWith = async (revision: string | null, settings: CmsSettings) => {
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const res = await client.api.settings.$put({ json: { revision, settings } });
      // The RPC types only declare the success response; the error body's
      // code is what distinguishes a conflict from other failures.
      const status: number = res.status;
      if (!res.ok) {
        const error = await parseApiErrorResponse(res);
        if (status === 409 || error?.code === "REVISION_CONFLICT") {
          const latest = latestFromDetails(error?.details);
          if (latest) {
            setConflict(latest);
          } else {
            setSaveError({
              kind: "text",
              text: "設定がほかの端末で変更されていましたが、最新の内容を確認できませんでした。「再試行」を押してください。",
            });
          }
          return;
        }
        setSaveError({ kind: "api", parts: describeApiError(error) });
        return;
      }
      const document = (await res.json()).data;
      setLoaded(document);
      setForm(formFromImage(document.settings.image));
      setVideoForm(formFromVideo(document.settings.video));
      setTextlintAllowText(textlintAllowTextFrom(document.settings.textlint.allow));
      setTextlintRulesText(textlintRulesTextFrom(document.settings.textlint.rules));
      setConflict(null);
      setFieldErrors({});
      setSaved(true);
      onSettingsChange?.(document);
    } catch {
      setSaveError({
        kind: "text",
        text: "保存できませんでした。通信状態を確認してもう一度お試しください。",
      });
    } finally {
      setSaving(false);
    }
  };

  const checkedCandidate = (base: CmsSettings): CmsSettings | null => {
    const parsedTextlint = parseTextlintRules(textlintRulesText);
    if (!parsedTextlint.rules) {
      setFieldErrors({ textlintRules: parsedTextlint.error });
      setSaved(false);
      return null;
    }
    const validated = validateSettings(buildCandidate(base, parsedTextlint.rules));
    if (!validated.settings) {
      setFieldErrors(validated.errors);
      setSaved(false);
      return null;
    }
    setFieldErrors({});
    return validated.settings;
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!loaded) {
      return;
    }
    const settings = checkedCandidate(loaded.settings);
    if (!settings) {
      return;
    }
    await saveWith(loaded.revision, settings);
  };

  const handleOverwrite = async () => {
    if (!conflict) {
      return;
    }
    // Overwriting layers my image, video and textlint settings over the latest.
    const settings = checkedCandidate(conflict.settings);
    if (!settings) {
      return;
    }
    await saveWith(conflict.revision, settings);
  };

  const handleUseLatest = () => {
    if (!conflict) {
      return;
    }
    const latest = conflict;
    setLoaded(latest);
    setForm(formFromImage(latest.settings.image));
    setVideoForm(formFromVideo(latest.settings.video));
    setTextlintAllowText(textlintAllowTextFrom(latest.settings.textlint.allow));
    setTextlintRulesText(textlintRulesTextFrom(latest.settings.textlint.rules));
    setConflict(null);
    setFieldErrors({});
    setSaveError(null);
    setSaved(false);
    onSettingsChange?.(latest);
  };

  const handleReset = () => {
    setForm(formFromImage(DEFAULT_CMS_SETTINGS.image));
    setVideoForm(formFromVideo(DEFAULT_CMS_SETTINGS.video));
    setTextlintAllowText(textlintAllowTextFrom(DEFAULT_CMS_SETTINGS.textlint.allow));
    setTextlintRulesText(textlintRulesTextFrom(DEFAULT_CMS_SETTINGS.textlint.rules));
    setFieldErrors({});
    setSaved(false);
  };

  // Unsaved means the form no longer matches what was loaded (or last
  // saved): closing then would silently drop the edits.
  const isDirty =
    loaded !== null &&
    (form.quality !== String(loaded.settings.image.quality) ||
      form.maxLongEdgePx !== String(loaded.settings.image.maxLongEdgePx) ||
      form.allowLargerOutput !== loaded.settings.image.allowLargerOutput ||
      videoForm.videoBitrateKbps !== String(loaded.settings.video.videoBitrateKbps) ||
      videoForm.audioBitrateKbps !== String(loaded.settings.video.audioBitrateKbps) ||
      videoForm.maxEdgePx !== String(loaded.settings.video.maxEdgePx) ||
      videoForm.maxFps !== String(loaded.settings.video.maxFps) ||
      textlintAllowText !== textlintAllowTextFrom(loaded.settings.textlint.allow) ||
      textlintRulesText !== textlintRulesTextFrom(loaded.settings.textlint.rules));

  const requestClose = () => {
    if (saving) {
      return;
    }
    if (isDirty && !window.confirm("保存していない変更があります。破棄して閉じますか？")) {
      return;
    }
    dialogRef.current?.close();
  };

  // A conflict appears at the foot of a long form; move focus to it so the
  // choice is found without scrolling hunting for it.
  useEffect(() => {
    if (conflict) {
      conflictRef.current?.focus();
    }
  }, [conflict]);

  const mineImage = loaded ? imageFromForm(form, loaded.settings.image) : null;
  const mineVideo = loaded ? videoFromForm(videoForm, loaded.settings.video) : null;
  const mineTextlint = parseTextlintRules(textlintRulesText).rules;
  const diffLines =
    conflict && mineImage && mineVideo
      ? [
          ...imageDiffLines(conflict.settings.image, mineImage),
          ...videoDiffLines(conflict.settings.video, mineVideo),
          ...textlintAllowDiffLines(
            conflict.settings.textlint.allow,
            textlintAllowFrom(textlintAllowText),
          ),
          ...textlintDiffLines(conflict.settings.textlint.rules, mineTextlint),
        ]
      : [];
  const settingsDisabled = !loaded || loading || saving;
  const errorEntries = ERROR_FIELD_LABELS.flatMap(([field, label]) =>
    fieldErrors[field] ? [{ field, label, message: fieldErrors[field] }] : [],
  );

  return (
    <>
      <Button variant="ghost" size="icon" aria-label="設定" title="設定" onClick={open}>
        <Settings className="h-4 w-4" />
      </Button>

      <ModalDialog
        dialogRef={dialogRef}
        closeDisabled={saving}
        onRequestClose={requestClose}
        aria-labelledby={`${uid}-heading`}
        onClose={() => openerRef.current?.focus()}
        // Closing now would not stop the request; the save outcome would be lost.
        // With unsaved edits, Esc asks first, like the X and a click outside do.
        onCancel={(event) => {
          if (saving || isDirty) {
            event.preventDefault();
            requestClose();
          }
        }}
      >
        {/* noValidate: range errors must reach the schema check so they can be shown by the field. */}
        <form noValidate onSubmit={(event) => void handleSubmit(event)}>
          <div className={DIALOG_FRAME_CLASS}>
            <h2 id={`${uid}-heading`} ref={headingRef} tabIndex={-1} className={DIALOG_TITLE_CLASS}>
              設定
            </h2>

            <div ref={bodyRef} className={DIALOG_BODY_CLASS}>
              {loading && <p className="text-sm text-muted-foreground">読み込み中…</p>}

              {loadError && (
                <div
                  role="alert"
                  className="flex flex-col items-start gap-2 text-sm text-destructive"
                >
                  <p>
                    設定を読み込めませんでした。
                    <ApiErrorText parts={loadError.parts} />
                    {loadError.suffix}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={loading}
                    onClick={() => void load()}
                  >
                    再試行
                  </Button>
                </div>
              )}

              <div className="flex flex-col gap-1">
                <label htmlFor={qualityId} className={FIELD_LABEL_CLASS}>
                  画質（1〜100）
                </label>
                <input
                  id={qualityId}
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={form.quality}
                  disabled={settingsDisabled}
                  aria-describedby={fieldErrors.quality ? `${qualityId}-error` : undefined}
                  onChange={(event) =>
                    setForm((previous) => ({ ...previous, quality: event.target.value }))
                  }
                  className={FIELD_CLASS}
                />
                {fieldErrors.quality && (
                  <p id={`${qualityId}-error`} className={FIELD_ERROR_CLASS}>
                    {fieldErrors.quality}
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={maxLongEdgeId} className={FIELD_LABEL_CLASS}>
                  長辺の上限（100〜4096 px）
                </label>
                <input
                  id={maxLongEdgeId}
                  type="number"
                  min={100}
                  max={4096}
                  step={1}
                  value={form.maxLongEdgePx}
                  disabled={settingsDisabled}
                  aria-describedby={
                    fieldErrors.maxLongEdgePx ? `${maxLongEdgeId}-error` : undefined
                  }
                  onChange={(event) =>
                    setForm((previous) => ({ ...previous, maxLongEdgePx: event.target.value }))
                  }
                  className={FIELD_CLASS}
                />
                {fieldErrors.maxLongEdgePx && (
                  <p id={`${maxLongEdgeId}-error`} className={FIELD_ERROR_CLASS}>
                    {fieldErrors.maxLongEdgePx}
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-1">
                <label
                  htmlFor={allowLargerId}
                  className="flex items-center gap-2 text-sm pointer-coarse:min-h-11"
                >
                  <input
                    id={allowLargerId}
                    type="checkbox"
                    checked={form.allowLargerOutput}
                    disabled={settingsDisabled}
                    onChange={(event) =>
                      setForm((previous) => ({
                        ...previous,
                        allowLargerOutput: event.target.checked,
                      }))
                    }
                  />
                  元より大きくなっても変換後を送る
                </label>
                {fieldErrors.allowLargerOutput && (
                  <p className={FIELD_ERROR_CLASS}>{fieldErrors.allowLargerOutput}</p>
                )}
              </div>

              <h3 className="text-sm font-semibold">動画</h3>

              <div className="flex flex-col gap-1">
                <label htmlFor={videoBitrateId} className={FIELD_LABEL_CLASS}>
                  映像ビットレート（200〜20000 kbps）
                </label>
                <input
                  id={videoBitrateId}
                  type="number"
                  min={200}
                  max={20000}
                  step={1}
                  value={videoForm.videoBitrateKbps}
                  disabled={settingsDisabled}
                  aria-describedby={
                    fieldErrors.videoBitrateKbps ? `${videoBitrateId}-error` : undefined
                  }
                  onChange={(event) =>
                    setVideoForm((previous) => ({
                      ...previous,
                      videoBitrateKbps: event.target.value,
                    }))
                  }
                  className={FIELD_CLASS}
                />
                {fieldErrors.videoBitrateKbps && (
                  <p id={`${videoBitrateId}-error`} className={FIELD_ERROR_CLASS}>
                    {fieldErrors.videoBitrateKbps}
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={audioBitrateId} className={FIELD_LABEL_CLASS}>
                  音声ビットレート（16〜320 kbps）
                </label>
                <input
                  id={audioBitrateId}
                  type="number"
                  min={16}
                  max={320}
                  step={1}
                  value={videoForm.audioBitrateKbps}
                  disabled={settingsDisabled}
                  aria-describedby={
                    fieldErrors.audioBitrateKbps ? `${audioBitrateId}-error` : undefined
                  }
                  onChange={(event) =>
                    setVideoForm((previous) => ({
                      ...previous,
                      audioBitrateKbps: event.target.value,
                    }))
                  }
                  className={FIELD_CLASS}
                />
                {fieldErrors.audioBitrateKbps && (
                  <p id={`${audioBitrateId}-error`} className={FIELD_ERROR_CLASS}>
                    {fieldErrors.audioBitrateKbps}
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={maxEdgeId} className={FIELD_LABEL_CLASS}>
                  幅・高さの上限（160〜3840 px）
                </label>
                <input
                  id={maxEdgeId}
                  type="number"
                  min={160}
                  max={3840}
                  step={1}
                  value={videoForm.maxEdgePx}
                  disabled={settingsDisabled}
                  aria-describedby={fieldErrors.maxEdgePx ? `${maxEdgeId}-error` : undefined}
                  onChange={(event) =>
                    setVideoForm((previous) => ({ ...previous, maxEdgePx: event.target.value }))
                  }
                  className={FIELD_CLASS}
                />
                {fieldErrors.maxEdgePx && (
                  <p id={`${maxEdgeId}-error`} className={FIELD_ERROR_CLASS}>
                    {fieldErrors.maxEdgePx}
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={maxFpsId} className={FIELD_LABEL_CLASS}>
                  最大 fps（1〜120）
                </label>
                <input
                  id={maxFpsId}
                  type="number"
                  min={1}
                  max={120}
                  step={1}
                  value={videoForm.maxFps}
                  disabled={settingsDisabled}
                  aria-describedby={fieldErrors.maxFps ? `${maxFpsId}-error` : undefined}
                  onChange={(event) =>
                    setVideoForm((previous) => ({ ...previous, maxFps: event.target.value }))
                  }
                  className={FIELD_CLASS}
                />
                {fieldErrors.maxFps && (
                  <p id={`${maxFpsId}-error`} className={FIELD_ERROR_CLASS}>
                    {fieldErrors.maxFps}
                  </p>
                )}
              </div>

              <h3 className="text-sm font-semibold">textlint</h3>

              <div className="flex flex-col gap-1">
                <label htmlFor={textlintAllowId} className={FIELD_LABEL_CLASS}>
                  校正から除外する語句
                </label>
                <p id={`${textlintAllowId}-description`} className={FIELD_HINT_CLASS}>
                  1行に1つずつ書きます。その語句の中への指摘だけを消します。
                </p>
                <textarea
                  id={textlintAllowId}
                  rows={3}
                  spellCheck={false}
                  value={textlintAllowText}
                  disabled={settingsDisabled}
                  aria-describedby={
                    fieldErrors.textlintAllow
                      ? `${textlintAllowId}-error`
                      : `${textlintAllowId}-description`
                  }
                  onChange={(event) => setTextlintAllowText(event.target.value)}
                  className={FIELD_CLASS}
                />
                {fieldErrors.textlintAllow && (
                  <p id={`${textlintAllowId}-error`} className={FIELD_ERROR_CLASS}>
                    {fieldErrors.textlintAllow}
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={textlintRulesId} className={FIELD_LABEL_CLASS}>
                  textlintのルール（初期設定への上書き）
                </label>
                <p id={`${textlintRulesId}-description`} className={FIELD_HINT_CLASS}>
                  初期設定のルールへの上書きです。空の {"{}"} は初期設定のままです。
                </p>
                <details className={FIELD_HINT_CLASS}>
                  <summary className="cursor-pointer">詳しく</summary>
                  <p>
                    {
                      "指定したルールのオプションは初期値と深くマージされず丸ごと置き換わります。プリセットで一部のサブルールだけを指定した場合は、指定しなかったサブルールは初期値のままです。プリセット名にtrue / falseを指定すると、配下の全サブルールに適用されます。バンドルにないルールは追加できません。"
                    }
                  </p>
                </details>
                <textarea
                  id={textlintRulesId}
                  rows={8}
                  spellCheck={false}
                  value={textlintRulesText}
                  disabled={settingsDisabled}
                  aria-describedby={
                    fieldErrors.textlintRules
                      ? `${textlintRulesId}-error`
                      : `${textlintRulesId}-description`
                  }
                  onChange={(event) => setTextlintRulesText(event.target.value)}
                  className={cn(FIELD_CLASS, "font-mono")}
                />
                {fieldErrors.textlintRules && (
                  <p id={`${textlintRulesId}-error`} className={FIELD_ERROR_CLASS}>
                    {fieldErrors.textlintRules}
                  </p>
                )}
                <details>
                  <summary className="cursor-pointer text-sm">初期設定のルールを表示</summary>
                  <textarea
                    aria-label="初期設定のtextlintルール"
                    readOnly
                    rows={8}
                    value={INITIAL_TEXTLINT_RULES_JSON}
                    className={cn(FIELD_CLASS, "mt-1 bg-muted font-mono")}
                  />
                </details>
              </div>

              {conflict && (
                <div
                  ref={conflictRef}
                  tabIndex={-1}
                  role="alert"
                  className="flex flex-col gap-2 rounded-md border border-border p-3"
                >
                  <h3 className="text-sm font-semibold">設定の競合</h3>
                  <p className="text-sm">
                    ほかの端末で先に設定が変更されました。保存されていません。違う項目は次のとおりです。
                  </p>
                  {diffLines.length > 0 ? (
                    <ul className="list-disc pl-5 text-sm">
                      {diffLines.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm">画像・動画・textlintの設定に違いはありません。</p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" disabled={saving} onClick={handleUseLatest}>
                      最新の設定を使う
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={saving}
                      onClick={() => void handleOverwrite()}
                    >
                      自分の設定で上書きする
                    </Button>
                  </div>
                </div>
              )}

              <div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-destructive"
                  disabled={settingsDisabled}
                  onClick={handleReset}
                >
                  初期値に戻す（保存が必要です）
                </Button>
              </div>
            </div>

            {/* Outside the scrolling body so the outcome of 保存 is seen even when
                the form is scrolled away from it on a phone (ADR-089 Decision 1). */}
            {(saved || saveError || errorEntries.length > 0) && (
              <div className="flex flex-col gap-1 border-t border-border px-4 pt-3">
                {saved && (
                  <p role="status" className="inline-flex items-center gap-1 text-sm text-success">
                    <Check className="h-4 w-4" aria-hidden />
                    保存しました。
                  </p>
                )}

                {saveError && (
                  <p role="alert" className={FIELD_ERROR_CLASS}>
                    {saveError.kind === "api" ? (
                      <>
                        保存できませんでした。
                        <ApiErrorText parts={saveError.parts} />
                      </>
                    ) : (
                      saveError.text
                    )}
                  </p>
                )}

                {errorEntries.length > 0 && (
                  <p role="alert" className={FIELD_ERROR_CLASS}>
                    {errorEntries.length} 件の項目を直してください。
                  </p>
                )}
              </div>
            )}

            <div className={DIALOG_FOOTER_CLASS}>
              <Button type="submit" size="sm" disabled={settingsDisabled}>
                保存
              </Button>
            </div>
          </div>
        </form>
      </ModalDialog>
    </>
  );
}
