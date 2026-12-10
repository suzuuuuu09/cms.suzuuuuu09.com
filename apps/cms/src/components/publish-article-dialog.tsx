import { type FrontmatterIssueInput, type PublicationCheckResult } from "@cms/api-contract/schemas";
import {
  ConfirmActionDialog,
  type ConfirmOutcome,
  type ConfirmPreparation,
} from "@/components/confirm-action-dialog";

/** What the pre-publish check found, prepared after any unsynced edits are saved (ADR-082). */
export type PublishPreparation =
  | { kind: "ready"; check: PublicationCheckResult }
  | { kind: "error"; message: string };

export type PublishOutcome =
  | { kind: "success"; commitSha: string }
  | { kind: "error"; message: string; stale?: boolean; issues?: FrontmatterIssueInput[] };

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
  const prepare = async (): Promise<ConfirmPreparation<PublicationCheckResult>> => {
    const preparation = await onPrepare();
    return preparation.kind === "ready" ? { kind: "ready", value: preparation.check } : preparation;
  };

  const publish = async (): Promise<ConfirmOutcome> => {
    const outcome = await onPublish();
    if (outcome.kind === "success") {
      return outcome;
    }
    return {
      kind: "error",
      message: outcome.message,
      ...(outcome.stale ? { stale: true } : {}),
      ...(outcome.issues && outcome.issues.length > 0
        ? {
            detail: (
              <div className="flex flex-col gap-1">
                <h3 className="text-sm font-semibold">公開できない理由</h3>
                <ul className="list-disc pl-5 text-sm text-destructive">
                  {outcome.issues.map((issue, index) => (
                    <li key={index}>{issueText(issue)}</li>
                  ))}
                </ul>
              </div>
            ),
          }
        : {}),
    };
  };

  return (
    <ConfirmActionDialog
      triggerLabel={published ? "更新を公開" : "公開"}
      disabled={disabled}
      heading="公開の確認"
      description={
        published
          ? "下書きの内容を main に反映し、公開を更新します。"
          : "記事を main に反映して公開します。"
      }
      preparingLabel="未同期の変更を保存して確認中…"
      prepareErrorMessage="CMS API に接続できませんでした。"
      actionErrorMessage="CMS API に接続できませんでした。"
      successLabel="main に反映しました"
      confirmLabel={published ? "更新を公開" : "公開する"}
      confirmingLabel="公開中…"
      canConfirm={(check) => check.frontmatterIssues.length === 0}
      onPrepare={prepare}
      onAction={publish}
    >
      {(check) => (
        <>
          {check.frontmatterIssues.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">公開できない理由</h3>
              <ul className="list-disc pl-5 text-sm text-destructive">
                {check.frontmatterIssues.map((issue, index) => (
                  <li key={index}>{issueText(issue)}</li>
                ))}
              </ul>
            </div>
          )}

          {check.referenceIssues.length > 0 && (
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
        </>
      )}
    </ConfirmActionDialog>
  );
}
