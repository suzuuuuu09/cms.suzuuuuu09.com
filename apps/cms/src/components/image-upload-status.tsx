import { Button } from "@/components/ui/button";
import { AnimatedCheck } from "@/components/ui/animated-check";
import { FIELD_ERROR_CLASS } from "@/components/ui/styles";

export type ImageUploadPhase =
  | "waiting"
  | "converting"
  | "uploading"
  | "done"
  | "failed"
  | "cancelled";

export interface ImageUploadJobView {
  id: string;
  fileName: string;
  phase: ImageUploadPhase;
  progressPercent: number | null;
  message: string | null;
  /**
   * False only when retrying cannot help: a conversion failure that the same
   * input file would repeat identically (no WebP output, over the size limit).
   */
  canRetry: boolean;
  /**
   * The server key of the stored asset, set once the upload itself succeeded.
   * Undefined while the caller has not wired it yet.
   */
  assetKey?: string | null;
  /**
   * Whether the body reference was inserted after the upload succeeded.
   * Undefined means unknown (the caller has not wired it yet), in which case
   * the row keeps its previous "完了" plus message display.
   */
  inserted?: boolean;
  /** The picked file's media, so a stored-but-not-inserted row names it correctly. */
  kind?: "image" | "video";
}

interface ImageUploadStatusProps {
  jobs: ImageUploadJobView[];
  onCancel: (jobId: string) => void;
  onRetry: (jobId: string) => void;
  onClose: (jobId: string) => void;
  /**
   * Inserts the stored asset of a completed-but-not-inserted job into the
   * body. When omitted, no insert button is shown for such jobs.
   */
  onInsertAsset?: (jobId: string) => void;
}

/** ADR-070: progress, cancel, and retry for editor image uploads (R-25). */
export function ImageUploadStatus({
  jobs,
  onCancel,
  onRetry,
  onClose,
  onInsertAsset,
}: ImageUploadStatusProps) {
  if (jobs.length === 0) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex max-h-40 flex-col gap-1 overflow-y-auto border-t border-border bg-background px-4 py-2 text-sm"
    >
      {jobs.map((job) => (
        <div key={job.id} className="upload-row-enter flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-medium">{job.fileName}</span>
            {job.phase === "waiting" && (
              <span className="shrink-0 text-muted-foreground tabular-nums">待機中…</span>
            )}
            {job.phase === "converting" && (
              <span className="shrink-0 text-muted-foreground tabular-nums">
                変換中…{job.progressPercent !== null ? `${job.progressPercent}%` : ""}
              </span>
            )}
            {job.phase === "uploading" && (
              <span className="shrink-0 text-muted-foreground tabular-nums">
                アップロード中…{job.progressPercent !== null ? `${job.progressPercent}%` : ""}
              </span>
            )}
            {job.phase === "done" && job.inserted === true && (
              <span className="inline-flex shrink-0 items-center gap-1 text-success">
                <AnimatedCheck className="h-4 w-4 shrink-0" />
                完了（本文に挿入済み）
              </span>
            )}
            {job.phase === "done" && job.inserted === false && (
              <span className="inline-flex shrink-0 items-center gap-1 text-success">
                <AnimatedCheck className="h-4 w-4 shrink-0" />
                完了（保存済み・本文には未挿入）
              </span>
            )}
            {job.phase === "done" && job.inserted === undefined && (
              <span className="inline-flex shrink-0 items-center gap-1 text-success">
                <AnimatedCheck className="h-4 w-4 shrink-0" />
                完了
              </span>
            )}
            {job.phase === "failed" && (
              <span role="alert" className={`min-w-0 ${FIELD_ERROR_CLASS}`}>
                {job.message ?? "アップロードに失敗しました。"}
              </span>
            )}
            {job.phase === "cancelled" && (
              <span className="shrink-0 text-muted-foreground tabular-nums">
                {job.message ?? "キャンセルしました。"}
              </span>
            )}
          </div>

          {job.phase === "done" && job.inserted === false && (
            <div className="flex flex-col gap-1">
              {job.message && <span className={FIELD_ERROR_CLASS}>{job.message}</span>}
              <span className="text-muted-foreground">
                {job.kind === "video"
                  ? "動画自体は保存されています。"
                  : job.kind === "image"
                    ? "画像自体は保存されています。"
                    : "ファイル自体は保存されています。"}
                画像タブからいつでも挿入できます。
              </span>
            </div>
          )}
          {job.phase === "done" && job.inserted === undefined && job.message && (
            <span className={FIELD_ERROR_CLASS}>{job.message}</span>
          )}

          <div className="flex items-center justify-end gap-2">
            {job.phase === "waiting" && (
              <Button
                size="sm"
                variant="outline"
                className="h-6 shrink-0"
                onClick={() => onCancel(job.id)}
              >
                キャンセル
              </Button>
            )}
            {job.phase === "converting" && (
              <>
                {job.progressPercent !== null && (
                  <span
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={job.progressPercent}
                    aria-label="変換の進捗"
                    className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
                  >
                    <span
                      className="block h-full w-full origin-left bg-primary transition-transform duration-[250ms] ease-linear"
                      style={{ transform: `scaleX(${job.progressPercent / 100})` }}
                    />
                  </span>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 shrink-0"
                  onClick={() => onCancel(job.id)}
                >
                  キャンセル
                </Button>
              </>
            )}
            {job.phase === "uploading" && (
              <>
                {job.progressPercent !== null && (
                  <span
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={job.progressPercent}
                    aria-label="アップロードの進捗"
                    className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
                  >
                    <span
                      className="block h-full w-full origin-left bg-primary transition-transform duration-[250ms] ease-linear"
                      style={{ transform: `scaleX(${job.progressPercent / 100})` }}
                    />
                  </span>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 shrink-0"
                  onClick={() => onCancel(job.id)}
                >
                  キャンセル
                </Button>
              </>
            )}
            {job.phase === "done" && job.inserted === true && (
              <Button
                size="sm"
                variant="ghost"
                className="h-6 shrink-0"
                onClick={() => onClose(job.id)}
              >
                閉じる
              </Button>
            )}
            {job.phase === "done" && job.inserted === false && (
              <>
                {job.assetKey && onInsertAsset && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 shrink-0"
                    onClick={() => onInsertAsset(job.id)}
                  >
                    本文に挿入
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 shrink-0"
                  onClick={() => onClose(job.id)}
                >
                  閉じる
                </Button>
              </>
            )}
            {job.phase === "done" && job.inserted === undefined && (
              <Button
                size="sm"
                variant="ghost"
                className="h-6 shrink-0"
                onClick={() => onClose(job.id)}
              >
                閉じる
              </Button>
            )}
            {job.phase === "failed" && (
              <>
                {job.canRetry && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 shrink-0"
                    onClick={() => onRetry(job.id)}
                  >
                    再試行
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 shrink-0"
                  onClick={() => onClose(job.id)}
                >
                  閉じる
                </Button>
              </>
            )}
            {job.phase === "cancelled" && (
              <>
                {job.canRetry && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 shrink-0"
                    onClick={() => onRetry(job.id)}
                  >
                    再試行
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 shrink-0"
                  onClick={() => onClose(job.id)}
                >
                  閉じる
                </Button>
              </>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
