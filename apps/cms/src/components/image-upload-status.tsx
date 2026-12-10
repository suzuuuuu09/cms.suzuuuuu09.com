import { Button } from "@/components/ui/button";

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
}

interface ImageUploadStatusProps {
  jobs: ImageUploadJobView[];
  onCancel: (jobId: string) => void;
  onRetry: (jobId: string) => void;
  onClose: (jobId: string) => void;
}

/** ADR-070: progress, cancel, and retry for editor image uploads (R-25). */
export function ImageUploadStatus({ jobs, onCancel, onRetry, onClose }: ImageUploadStatusProps) {
  if (jobs.length === 0) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-col gap-1 border-t border-border bg-background px-4 py-2 text-xs"
    >
      {jobs.map((job) => (
        <div key={job.id} className="flex flex-wrap items-center gap-2">
          <span className="max-w-full truncate font-medium">{job.fileName}</span>
          {job.phase === "waiting" && (
            <>
              <span className="text-muted-foreground">待機中…</span>
              <Button size="sm" variant="outline" className="h-6" onClick={() => onCancel(job.id)}>
                キャンセル
              </Button>
            </>
          )}
          {job.phase === "converting" && (
            <>
              <span className="text-muted-foreground">
                変換中…{job.progressPercent !== null ? `${job.progressPercent}%` : ""}
              </span>
              {job.progressPercent !== null && (
                <span
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={job.progressPercent}
                  aria-label="変換の進捗"
                  className="h-1.5 w-32 overflow-hidden rounded-full bg-muted"
                >
                  <span
                    className="block h-full bg-primary"
                    style={{ width: `${job.progressPercent}%` }}
                  />
                </span>
              )}
              <Button size="sm" variant="outline" className="h-6" onClick={() => onCancel(job.id)}>
                キャンセル
              </Button>
            </>
          )}
          {job.phase === "uploading" && (
            <>
              <span className="text-muted-foreground">
                アップロード中…{job.progressPercent !== null ? `${job.progressPercent}%` : ""}
              </span>
              {job.progressPercent !== null && (
                <span
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={job.progressPercent}
                  aria-label="アップロードの進捗"
                  className="h-1.5 w-32 overflow-hidden rounded-full bg-muted"
                >
                  <span
                    className="block h-full bg-primary"
                    style={{ width: `${job.progressPercent}%` }}
                  />
                </span>
              )}
              <Button size="sm" variant="outline" className="h-6" onClick={() => onCancel(job.id)}>
                キャンセル
              </Button>
            </>
          )}
          {job.phase === "done" && (
            <>
              <span className="text-muted-foreground">完了</span>
              {job.message && <span className="text-destructive">{job.message}</span>}
              <Button size="sm" variant="ghost" className="h-6" onClick={() => onClose(job.id)}>
                閉じる
              </Button>
            </>
          )}
          {job.phase === "failed" && (
            <>
              <span role="alert" className="text-destructive">
                {job.message ?? "アップロードに失敗しました。"}
              </span>
              {job.canRetry && (
                <Button size="sm" variant="outline" className="h-6" onClick={() => onRetry(job.id)}>
                  再試行
                </Button>
              )}
              <Button size="sm" variant="ghost" className="h-6" onClick={() => onClose(job.id)}>
                閉じる
              </Button>
            </>
          )}
          {job.phase === "cancelled" && (
            <>
              <span className="text-muted-foreground">{job.message ?? "キャンセルしました。"}</span>
              {job.canRetry && (
                <Button size="sm" variant="outline" className="h-6" onClick={() => onRetry(job.id)}>
                  再試行
                </Button>
              )}
              <Button size="sm" variant="ghost" className="h-6" onClick={() => onClose(job.id)}>
                閉じる
              </Button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}
