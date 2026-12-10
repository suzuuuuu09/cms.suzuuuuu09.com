import type { ArticleSummary } from "@cms/api-contract/schemas";
import { useId, useRef, useState } from "react";
import { BacklinkImpactList, type BacklinkPreparation } from "@/components/backlink-impact-list";
import { Button } from "@/components/ui/button";

export type DeleteArticleOutcome =
  | { kind: "success"; commitSha: string }
  | { kind: "error"; message: string };

interface DeleteArticleDialogProps {
  disabled: boolean;
  /** Saves unsynced edits, then loads the backlinks shown as the impact of deleting (ADR-082). */
  onPrepare: () => Promise<BacklinkPreparation>;
  onDelete: () => Promise<DeleteArticleOutcome>;
}

export function DeleteArticleDialog({ disabled, onPrepare, onDelete }: DeleteArticleDialogProps) {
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

  const handleDelete = async () => {
    setSubmitting(true);
    setActionError(null);
    try {
      const outcome = await onDelete();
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
        削除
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
            記事を削除
          </h2>
          <p className="text-xs text-muted-foreground">
            main
            から記事を削除します。削除した記事は「破棄・削除済み」から復元できる。公開済みの画像は削除しない。
          </p>

          {preparing && (
            <p role="status" className="text-sm text-muted-foreground">
              未同期の変更を保存して確認中…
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
              削除しました（{successSha.slice(0, 7)}）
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
                <Button
                  variant="destructive"
                  disabled={!canAct}
                  onClick={() => void handleDelete()}
                >
                  {submitting ? "削除中…" : "削除する"}
                </Button>
              </>
            )}
          </div>
        </div>
      </dialog>
    </>
  );
}
