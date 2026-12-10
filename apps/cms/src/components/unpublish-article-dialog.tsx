import type { ArticleSummary } from "@cms/api-contract/schemas";
import { useId, useRef, useState } from "react";
import { BacklinkImpactList, type BacklinkPreparation } from "@/components/backlink-impact-list";
import { Button } from "@/components/ui/button";

export type UnpublishOutcome =
  | { kind: "success"; commitSha: string }
  | { kind: "error"; message: string };

interface UnpublishArticleDialogProps {
  disabled: boolean;
  /** Loads the backlinks shown as the impact of unpublishing (ADR-082). */
  onPrepare: () => Promise<BacklinkPreparation>;
  onUnpublish: () => Promise<UnpublishOutcome>;
}

export function UnpublishArticleDialog({
  disabled,
  onPrepare,
  onUnpublish,
}: UnpublishArticleDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [backlinks, setBacklinks] = useState<ArticleSummary[] | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [successSha, setSuccessSha] = useState<string | null>(null);

  const busy = preparing || submitting;

  const open = () => {
    setBacklinks(null);
    setError(null);
    setActionError(null);
    setSuccessSha(null);
    dialogRef.current?.showModal();
    setPreparing(true);
    void (async () => {
      try {
        const preparation = await onPrepare();
        if (preparation.kind === "ready") {
          setBacklinks(preparation.backlinks);
        } else {
          setError(preparation.message);
        }
      } catch {
        setError("バックリンクを取得できませんでした。");
      } finally {
        setPreparing(false);
      }
    })();
  };

  const handleUnpublish = async () => {
    setSubmitting(true);
    setActionError(null);
    try {
      const outcome = await onUnpublish();
      if (outcome.kind === "success") {
        setSuccessSha(outcome.commitSha);
      } else {
        setActionError(outcome.message);
      }
    } catch {
      setActionError("CMS API に接続できませんでした。");
    } finally {
      setSubmitting(false);
    }
  };

  const canAct = backlinks !== null && !busy && successSha === null;

  return (
    <>
      <Button size="sm" variant="outline" className="h-6" disabled={disabled} onClick={open}>
        非公開にする
      </Button>

      <dialog
        ref={dialogRef}
        aria-labelledby={headingId}
        // Closing now would not stop the request.
        onCancel={(event) => busy && event.preventDefault()}
        className="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg border border-border bg-background p-4 text-foreground backdrop:bg-black/40"
      >
        <div className="flex flex-col gap-4">
          <h2 id={headingId} className="text-base font-semibold">
            記事を非公開にする
          </h2>
          <p className="text-xs text-muted-foreground">
            main の公開状態を非公開にします。下書きは変更しません。公開済みの画像は削除しません。
          </p>

          {preparing && (
            <p role="status" className="text-sm text-muted-foreground">
              バックリンクを確認中…
            </p>
          )}

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          {backlinks !== null && <BacklinkImpactList backlinks={backlinks} />}

          {actionError && (
            <p role="alert" className="text-sm text-destructive">
              {actionError}
            </p>
          )}

          {successSha !== null && (
            <p role="status" className="text-sm">
              非公開にしました（{successSha.slice(0, 7)}）
            </p>
          )}

          <div className="flex justify-end gap-2">
            {successSha !== null ? (
              <Button onClick={() => dialogRef.current?.close()}>閉じる</Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => dialogRef.current?.close()}
                >
                  キャンセル
                </Button>
                <Button disabled={!canAct} onClick={() => void handleUnpublish()}>
                  {submitting ? "処理中…" : "非公開にする"}
                </Button>
              </>
            )}
          </div>
        </div>
      </dialog>
    </>
  );
}
