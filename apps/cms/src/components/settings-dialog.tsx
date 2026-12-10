import type { CmsRpcClient } from "@cms/api-contract/client";
import {
  type CmsErrorCode,
  type CmsSettings,
  cmsSettingsSchema,
  DEFAULT_CMS_SETTINGS,
  type SettingsDocument,
  settingsDocumentSchema,
} from "@cms/api-contract/schemas";
import { Settings } from "lucide-react";
import { type FormEvent, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

interface SettingsDialogProps {
  client: CmsRpcClient;
  /** Called with the settings now in effect: on load, on save, on adopting the latest. */
  onSettingsChange?: (document: SettingsDocument) => void;
}

interface ImageForm {
  quality: string;
  maxLongEdgePx: string;
  allowLargerOutput: boolean;
}

interface VideoForm {
  videoBitrateKbps: string;
  audioBitrateKbps: string;
  maxEdgePx: string;
  maxFps: string;
}

type ImageField = "quality" | "maxLongEdgePx" | "allowLargerOutput";
type VideoField = "videoBitrateKbps" | "audioBitrateKbps" | "maxEdgePx" | "maxFps";
type Field = ImageField | VideoField;
type FieldErrors = Partial<Record<Field, string>>;

const FIELD_MESSAGES: Record<Field, string> = {
  quality: "画質は1〜100の整数で入力してください。",
  maxLongEdgePx: "長辺の上限は100〜4096の整数で入力してください。",
  allowLargerOutput: "設定に問題があります。",
  videoBitrateKbps: "映像ビットレートは200〜20000の整数で入力してください。",
  audioBitrateKbps: "音声ビットレートは16〜320の整数で入力してください。",
  maxEdgePx: "幅・高さの上限は160〜3840の整数で入力してください。",
  maxFps: "最大fpsは1〜120の整数で入力してください。",
};

const FIELD_LABELS: Record<Field, string> = {
  quality: "画質",
  maxLongEdgePx: "長辺の上限",
  allowLargerOutput: "元より大きい変換後を送る",
  videoBitrateKbps: "映像ビットレート",
  audioBitrateKbps: "音声ビットレート",
  maxEdgePx: "幅・高さの上限",
  maxFps: "最大fps",
};

const IMAGE_FIELDS: ImageField[] = ["quality", "maxLongEdgePx", "allowLargerOutput"];
const VIDEO_FIELDS: VideoField[] = ["videoBitrateKbps", "audioBitrateKbps", "maxEdgePx", "maxFps"];

function formFromImage(image: CmsSettings["image"]): ImageForm {
  return {
    quality: String(image.quality),
    maxLongEdgePx: String(image.maxLongEdgePx),
    allowLargerOutput: image.allowLargerOutput,
  };
}

function imageFromForm(form: ImageForm, base: CmsSettings["image"]): CmsSettings["image"] {
  return {
    ...base,
    quality: Number(form.quality),
    maxLongEdgePx: Number(form.maxLongEdgePx),
    allowLargerOutput: form.allowLargerOutput,
  };
}

function formFromVideo(video: CmsSettings["video"]): VideoForm {
  return {
    videoBitrateKbps: String(video.videoBitrateKbps),
    audioBitrateKbps: String(video.audioBitrateKbps),
    maxEdgePx: String(video.maxEdgePx),
    maxFps: String(video.maxFps),
  };
}

function videoFromForm(form: VideoForm, base: CmsSettings["video"]): CmsSettings["video"] {
  return {
    ...base,
    videoBitrateKbps: Number(form.videoBitrateKbps),
    audioBitrateKbps: Number(form.audioBitrateKbps),
    maxEdgePx: Number(form.maxEdgePx),
    maxFps: Number(form.maxFps),
  };
}

function validateSettings(
  settings: CmsSettings,
): { settings: CmsSettings; errors: null } | { settings: null; errors: FieldErrors } {
  const parsed = cmsSettingsSchema.safeParse(settings);
  if (parsed.success) {
    return { settings: parsed.data, errors: null };
  }
  const errors: FieldErrors = {};
  for (const issue of parsed.error.issues) {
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

interface ParsedErrorBody {
  code?: CmsErrorCode;
  message?: string;
  details?: Record<string, unknown>;
}

async function parseErrorBody(res: Response): Promise<ParsedErrorBody | null> {
  const body = (await res.json().catch(() => null)) as { error?: ParsedErrorBody } | null;
  return body?.error ?? null;
}

function latestFromDetails(details: Record<string, unknown> | undefined): SettingsDocument | null {
  const parsed = settingsDocumentSchema.safeParse(details?.latest);
  return parsed.success ? parsed.data : null;
}

function imageDiffLines(latest: CmsSettings["image"], mine: CmsSettings["image"]): string[] {
  return IMAGE_FIELDS.filter((field) => latest[field] !== mine[field]).map(
    (field) =>
      `${FIELD_LABELS[field]}: 最新 ${String(latest[field])} / 自分 ${String(mine[field])}`,
  );
}

function videoDiffLines(latest: CmsSettings["video"], mine: CmsSettings["video"]): string[] {
  return VIDEO_FIELDS.filter((field) => latest[field] !== mine[field]).map(
    (field) =>
      `${FIELD_LABELS[field]}: 最新 ${String(latest[field])} / 自分 ${String(mine[field])}`,
  );
}

export function SettingsDialog({ client, onSettingsChange }: SettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const uid = useId().replace(/:/g, "");
  const qualityId = `${uid}-quality`;
  const maxLongEdgeId = `${uid}-max-long-edge`;
  const allowLargerId = `${uid}-allow-larger-output`;
  const videoBitrateId = `${uid}-video-bitrate`;
  const audioBitrateId = `${uid}-audio-bitrate`;
  const maxEdgeId = `${uid}-max-edge`;
  const maxFpsId = `${uid}-max-fps`;

  const [loaded, setLoaded] = useState<SettingsDocument | null>(null);
  const [form, setForm] = useState<ImageForm>(() => formFromImage(DEFAULT_CMS_SETTINGS.image));
  const [videoForm, setVideoForm] = useState<VideoForm>(() =>
    formFromVideo(DEFAULT_CMS_SETTINGS.video),
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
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
        const error = await parseErrorBody(res);
        setLoaded(null);
        setLoadError(
          error?.code === "INVALID_SETTINGS"
            ? `設定を読み込めませんでした。保存された設定に問題があります${error.message ? `（${error.message}）` : ""}。初期値では上書きしません。`
            : `設定を読み込めませんでした${error?.message ? `（${error.message}）` : ""}。初期値では上書きしません。`,
        );
        return;
      }
      const document = (await res.json()).data;
      const parsed = settingsDocumentSchema.safeParse(document);
      if (!parsed.success) {
        setLoaded(null);
        setLoadError(
          "設定を読み込めませんでした。保存された設定に問題があります。初期値では上書きしません。",
        );
        return;
      }
      setLoaded(parsed.data);
      setForm(formFromImage(parsed.data.settings.image));
      setVideoForm(formFromVideo(parsed.data.settings.video));
      onSettingsChange?.(parsed.data);
    } catch {
      setLoaded(null);
      setLoadError(
        "設定を読み込めませんでした。通信状態を確認して「再読込」を押してください。初期値では上書きしません。",
      );
    } finally {
      setLoading(false);
    }
  };

  const open = () => {
    dialogRef.current?.showModal();
    void load();
  };

  const buildCandidate = (base: CmsSettings): CmsSettings => {
    // textlint is not edited here, so it rides along exactly as in the base
    // (loaded, or the latest on overwrite) instead of reverting another
    // device's change (ADR-066, ADR-073).
    return {
      ...base,
      image: imageFromForm(form, base.image),
      video: videoFromForm(videoForm, base.video),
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
        const error = await parseErrorBody(res);
        if (status === 409 || error?.code === "REVISION_CONFLICT") {
          const latest = latestFromDetails(error?.details);
          if (latest) {
            setConflict(latest);
          } else {
            setSaveError(
              "設定がほかの端末で変更されていましたが、最新の内容を確認できませんでした。「再読込」を押してください。",
            );
          }
          return;
        }
        setSaveError(
          error?.message
            ? `保存できませんでした（${error.message}）。`
            : "保存できませんでした。時間をおいてもう一度お試しください。",
        );
        return;
      }
      const document = (await res.json()).data;
      setLoaded(document);
      setForm(formFromImage(document.settings.image));
      setVideoForm(formFromVideo(document.settings.video));
      setConflict(null);
      setFieldErrors({});
      setSaved(true);
      onSettingsChange?.(document);
    } catch {
      setSaveError("保存できませんでした。通信状態を確認してもう一度お試しください。");
    } finally {
      setSaving(false);
    }
  };

  const checkedCandidate = (base: CmsSettings): CmsSettings | null => {
    const validated = validateSettings(buildCandidate(base));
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
    // Overwriting layers my image/video settings over the latest, so the
    // latest textlint (not edited here) is kept instead of being reverted.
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
    setConflict(null);
    setFieldErrors({});
    setSaveError(null);
    setSaved(false);
    onSettingsChange?.(latest);
  };

  const handleReset = () => {
    setForm(formFromImage(DEFAULT_CMS_SETTINGS.image));
    setVideoForm(formFromVideo(DEFAULT_CMS_SETTINGS.video));
    setFieldErrors({});
    setSaved(false);
  };

  const mineImage = loaded ? imageFromForm(form, loaded.settings.image) : null;
  const mineVideo = loaded ? videoFromForm(videoForm, loaded.settings.video) : null;
  const diffLines =
    conflict && mineImage && mineVideo
      ? [
          ...imageDiffLines(conflict.settings.image, mineImage),
          ...videoDiffLines(conflict.settings.video, mineVideo),
        ]
      : [];
  const settingsDisabled = !loaded || loading || saving;

  return (
    <>
      <Button variant="ghost" size="icon" aria-label="設定" title="設定" onClick={open}>
        <Settings className="h-4 w-4" />
      </Button>

      <dialog
        ref={dialogRef}
        aria-labelledby={`${uid}-heading`}
        // Closing now would not stop the request; the save outcome would be lost.
        onCancel={(event) => saving && event.preventDefault()}
        className="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg border border-border bg-background p-4 text-foreground backdrop:bg-black/40"
      >
        {/* noValidate: range errors must reach the schema check so they can be shown by the field. */}
        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => void handleSubmit(event)}
        >
          <h2 id={`${uid}-heading`} className="text-base font-semibold">
            設定
          </h2>

          {loading && <p className="text-sm text-muted-foreground">読み込み中…</p>}

          {loadError && (
            <div role="alert" className="flex flex-col items-start gap-2 text-sm text-destructive">
              <p>{loadError}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={() => void load()}
              >
                再読込
              </Button>
            </div>
          )}

          {saveError && (
            <p role="alert" className="text-sm text-destructive">
              {saveError}
            </p>
          )}

          <div className="flex flex-col gap-1">
            <label htmlFor={qualityId} className="text-sm font-medium">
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
              className="h-9 rounded-md border border-border bg-background px-2 text-sm"
            />
            {fieldErrors.quality && (
              <p id={`${qualityId}-error`} className="text-sm text-destructive">
                {fieldErrors.quality}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor={maxLongEdgeId} className="text-sm font-medium">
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
              aria-describedby={fieldErrors.maxLongEdgePx ? `${maxLongEdgeId}-error` : undefined}
              onChange={(event) =>
                setForm((previous) => ({ ...previous, maxLongEdgePx: event.target.value }))
              }
              className="h-9 rounded-md border border-border bg-background px-2 text-sm"
            />
            {fieldErrors.maxLongEdgePx && (
              <p id={`${maxLongEdgeId}-error`} className="text-sm text-destructive">
                {fieldErrors.maxLongEdgePx}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor={allowLargerId} className="flex items-center gap-2 text-sm">
              <input
                id={allowLargerId}
                type="checkbox"
                checked={form.allowLargerOutput}
                disabled={settingsDisabled}
                onChange={(event) =>
                  setForm((previous) => ({ ...previous, allowLargerOutput: event.target.checked }))
                }
              />
              元より大きくなっても変換後を送る
            </label>
            {fieldErrors.allowLargerOutput && (
              <p className="text-sm text-destructive">{fieldErrors.allowLargerOutput}</p>
            )}
          </div>

          <h3 className="text-sm font-semibold">動画</h3>

          <div className="flex flex-col gap-1">
            <label htmlFor={videoBitrateId} className="text-sm font-medium">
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
                setVideoForm((previous) => ({ ...previous, videoBitrateKbps: event.target.value }))
              }
              className="h-9 rounded-md border border-border bg-background px-2 text-sm"
            />
            {fieldErrors.videoBitrateKbps && (
              <p id={`${videoBitrateId}-error`} className="text-sm text-destructive">
                {fieldErrors.videoBitrateKbps}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor={audioBitrateId} className="text-sm font-medium">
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
                setVideoForm((previous) => ({ ...previous, audioBitrateKbps: event.target.value }))
              }
              className="h-9 rounded-md border border-border bg-background px-2 text-sm"
            />
            {fieldErrors.audioBitrateKbps && (
              <p id={`${audioBitrateId}-error`} className="text-sm text-destructive">
                {fieldErrors.audioBitrateKbps}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor={maxEdgeId} className="text-sm font-medium">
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
              className="h-9 rounded-md border border-border bg-background px-2 text-sm"
            />
            {fieldErrors.maxEdgePx && (
              <p id={`${maxEdgeId}-error`} className="text-sm text-destructive">
                {fieldErrors.maxEdgePx}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor={maxFpsId} className="text-sm font-medium">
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
              className="h-9 rounded-md border border-border bg-background px-2 text-sm"
            />
            {fieldErrors.maxFps && (
              <p id={`${maxFpsId}-error`} className="text-sm text-destructive">
                {fieldErrors.maxFps}
              </p>
            )}
          </div>

          {conflict && (
            <div role="alert" className="flex flex-col gap-2 rounded-md border border-border p-3">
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
                <p className="text-sm">画像・動画の設定に違いはありません。</p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={saving}
                  onClick={handleUseLatest}
                >
                  最新の設定を使う
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={saving}
                  onClick={() => void handleOverwrite()}
                >
                  自分の設定で上書きする
                </Button>
              </div>
            </div>
          )}

          {saved && (
            <p role="status" className="text-sm text-muted-foreground">
              保存しました。
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={settingsDisabled}
              onClick={handleReset}
            >
              初期値に戻す
            </Button>
            <span className="flex-1" />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => dialogRef.current?.close()}
            >
              閉じる
            </Button>
            <Button type="submit" size="sm" disabled={settingsDisabled}>
              保存
            </Button>
          </div>
        </form>
      </dialog>
    </>
  );
}
