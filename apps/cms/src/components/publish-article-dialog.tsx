import { type FrontmatterIssueInput, type PublicationCheckResult } from "@cms/api-contract/schemas";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

/** What the pre-publish check found, prepared after any unsynced edits are saved (ADR-082). */
export type PublishPreparation =
  | { kind: "ready"; check: PublicationCheckResult }
  | { kind: "error"; message: string };

export type PublishOutcome =
  | { kind: "success"; commitSha: string }
  | { kind: "error"; message: string; issues?: FrontmatterIssueInput[] };

interface PublishArticleDialogProps {
  published: boolean;
  disabled: boolean;
  /** Saves unsynced edits, then runs the publication check; publishing is refused when saving fails. */
  onPrepare: () => Promise<PublishPreparation>;
  onPublish: () => Promise<PublishOutcome>;
}

function issueText(issue: FrontmatterIssueInput): string {
  return issue.field ? `${issue.field}：${issue.message}` : issue.message;
}

export function PublishArticleDialog({
  published,
  disabled,
  onPrepare,
  onPublish,
}: PublishArticleDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [check, setCheck] = useState<PublicationCheckResult | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [publishIssues, setPublishIssues] = useState<FrontmatterIssueInput[] | null>(null);
  const [successSha, setSuccessSha] = useState<string | null>(null);

  const busy = preparing || publishing;

  const open = () => {
    setCheck(null);
    setError(null);
    setPublishError(null);
    setPublishIssues(null);
    setSuccessSha(null);
    dialogRef.current?.showModal();
    setPreparing(true);
    void (async () => {
      try {
        const preparation = await onPrepare();
        if (preparation.kind === "ready") {
          setCheck(preparation.check);
        } else {
          setError(preparation.message);
        }
      } catch {
        setError("CMS API に接続できませんでした。");
      } finally {
        setPreparing(false);
      }
    })();
  };

  const handlePublish = async () => {
    setPublishing(true);
    setPublishError(null);
    setPublishIssues(null);
    try {
      const outcome = await onPublish();
      if (outcome.kind === "success") {
        setSuccessSha(outcome.commitSha);
      } else {
        setPublishError(outcome.message);
        if (outcome.issues) {
          setPublishIssues(outcome.issues);
        }
      }
    } catch {
      setPublishError("CMS API に接続できませんでした。");
    } finally {
      setPublishing(false);
    }
  };

  const canPublish =
    check !== null && check.frontmatterIssues.length === 0 && !busy && successSha === null;
  const triggerLabel = published ? "更新を公開" : "公開";

  return (
    <>
      <Button size="sm" variant="outline" className="h-6" disabled={disabled} onClick={open}>
        {triggerLabel}
      </Button>

      <dialog
        ref={dialogRef}
        aria-labelledby={headingId}
        // Closing now would not stop the check or the publish request.
        onCancel={(event) => busy && event.preventDefault()}
        className="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg border border-border bg-background p-4 text-foreground backdrop:bg-black/40"
      >
        <div className="flex flex-col gap-4">
          <h2 id={headingId} className="text-base font-semibold">
            公開の確認
          </h2>
          <p className="text-xs text-muted-foreground">
            {published
              ? "下書きの内容を main に反映し、公開を更新します。"
              : "記事を main に反映して公開します。"}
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

          {check && check.frontmatterIssues.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">公開できない理由</h3>
              <ul className="list-disc pl-5 text-sm text-destructive">
                {check.frontmatterIssues.map((issue, index) => (
                  <li key={index}>{issueText(issue)}</li>
                ))}
              </ul>
            </div>
          )}

          {check && check.referenceIssues.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">参照の警告</h3>
              <p className="text-sm text-muted-foreground">
                公開はできますが、次の参照に問題があります。
              </p>
              <ul className="list-disc pl-5 text-sm">
                {check.referenceIssues.map((issue, index) => (
                  <li key={index}>{issue.message}</li>
                ))}
              </ul>
            </div>
          )}

          {publishError && (
            <p role="alert" className="text-sm text-destructive">
              {publishError}
            </p>
          )}

          {publishIssues && publishIssues.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">公開できない理由</h3>
              <ul className="list-disc pl-5 text-sm text-destructive">
                {publishIssues.map((issue, index) => (
                  <li key={index}>{issueText(issue)}</li>
                ))}
              </ul>
            </div>
          )}

          {successSha !== null && (
            <p role="status" className="text-sm">
              main に反映しました（{successSha.slice(0, 7)}）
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
                <Button disabled={!canPublish} onClick={() => void handlePublish()}>
                  {publishing ? "公開中…" : published ? "更新を公開" : "公開する"}
                </Button>
              </>
            )}
          </div>
        </div>
      </dialog>
    </>
  );
}
