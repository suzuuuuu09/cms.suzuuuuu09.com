import {
  type DeployStatusResult,
  type FrontmatterIssueInput,
  type PublicationCheckResult,
} from "@cms/api-contract/schemas";
import { useEffect, useRef, useState } from "react";
import {
  ConfirmActionDialog,
  type ConfirmOutcome,
  type ConfirmPreparation,
} from "@/components/confirm-action-dialog";

// The deploy status is polled every 10 seconds and given up after about
// ten minutes: a push workflow that has not settled by then is not going
// to settle while this dialog stays open (ADR-083).
const DEPLOY_POLL_INTERVAL_MS = 10_000;
const DEPLOY_POLL_MAX_ATTEMPTS = 60;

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
  /** Reads one pushed commit's deploy state; omitted disables the status display (ADR-083). */
  onLoadDeployStatus?: (commitSha: string) => Promise<DeployStatusResult>;
}

function issueText(issue: FrontmatterIssueInput): string {
  return issue.field ? `${issue.field}：${issue.message}` : issue.message;
}

export function PublishArticleDialog({
  published,
  disabled,
  onPrepare,
  onPublish,
  onLoadDeployStatus,
}: PublishArticleDialogProps) {
  // The shared dialog owns its success line; the commit it published is kept
  // here so the deploy status can be watched after the fact (ADR-083).
  const [publishedSha, setPublishedSha] = useState<string | null>(null);
  const [deployStatus, setDeployStatus] = useState<DeployStatusResult | null>(null);
  // The poll reads the loader through a ref so a fresh callback identity on
  // re-render does not restart the ten-minute budget.
  const loadDeployStatusRef = useRef(onLoadDeployStatus);
  useEffect(() => {
    loadDeployStatusRef.current = onLoadDeployStatus;
  });

  // After a publish, watch the pushed commit until GitHub settles it
  // (ADR-083). Reopening the dialog (its preparation resets this below) or
  // unmounting stops the polls.
  useEffect(() => {
    if (publishedSha === null) {
      return;
    }
    const loadDeployStatus = loadDeployStatusRef.current;
    if (!loadDeployStatus) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;

    const poll = async () => {
      attempts += 1;
      let result: DeployStatusResult | null = null;
      try {
        result = await loadDeployStatus(publishedSha);
      } catch {
        // A transient failure (5xx, dropped connection, token issuance) is
        // not the state: keep watching until the attempt budget runs out.
        result = null;
      }
      if (cancelled) {
        return;
      }
      if (result !== null) {
        setDeployStatus(result);
      }
      if (result !== null && result.status !== "pending") {
        return;
      }
      if (attempts >= DEPLOY_POLL_MAX_ATTEMPTS) {
        // Still unsettled after about ten minutes: say so instead of
        // leaving the dialog claiming it is still checking.
        setDeployStatus({ status: "unknown", runUrl: null });
        return;
      }
      timer = setTimeout(() => void poll(), DEPLOY_POLL_INTERVAL_MS);
    };
    void poll();

    return () => {
      cancelled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    };
  }, [publishedSha]);

  const prepare = async (): Promise<ConfirmPreparation<PublicationCheckResult>> => {
    // A new preparation is a new dialog opening, so the previous publish's
    // deploy watch is over.
    setPublishedSha(null);
    setDeployStatus(null);
    const preparation = await onPrepare();
    return preparation.kind === "ready" ? { kind: "ready", value: preparation.check } : preparation;
  };

  const publish = async (): Promise<ConfirmOutcome> => {
    const outcome = await onPublish();
    if (outcome.kind === "success") {
      setPublishedSha(outcome.commitSha);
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
      canConfirm={(check) =>
        check.frontmatterIssues.length === 0 && check.missingAssets.length === 0
      }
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

          {check.assetsToCopy.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">コピーする画像</h3>
              <p className="text-sm text-muted-foreground">
                次の画像を公開用にコピーしてから公開します。
              </p>
              <ul className="list-disc pl-5 text-sm">
                {check.assetsToCopy.map((key) => (
                  <li key={key}>{key}</li>
                ))}
              </ul>
            </div>
          )}

          {check.missingAssets.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="text-sm font-semibold">見つからない画像</h3>
              <p className="text-sm text-muted-foreground">
                次の画像が見つからないため公開できません。アップロードするか参照を外してください。
              </p>
              <ul className="list-disc pl-5 text-sm text-destructive">
                {check.missingAssets.map((key) => (
                  <li key={key}>{key}</li>
                ))}
              </ul>
            </div>
          )}

          {publishedSha !== null && (
            <div className="flex flex-col gap-1">
              {onLoadDeployStatus &&
                (deployStatus === null || deployStatus.status === "pending") && (
                  <p role="status" className="text-sm text-muted-foreground">
                    デプロイの状態を確認中…
                  </p>
                )}
              {deployStatus?.status === "success" && (
                <p role="status" className="text-sm">
                  デプロイが成功しました。
                </p>
              )}
              {deployStatus?.status === "failure" && (
                <p role="alert" className="text-sm text-destructive">
                  デプロイが失敗しました。
                  {deployStatus.runUrl && (
                    <a
                      href={deployStatus.runUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="underline"
                    >
                      GitHub の実行を見る
                    </a>
                  )}
                  再試行は GitHub の画面で行えます。
                </p>
              )}
              {deployStatus?.status === "unknown" && (
                <p role="status" className="text-sm text-muted-foreground">
                  デプロイの状態は取得できませんでした。
                </p>
              )}
            </div>
          )}
        </>
      )}
    </ConfirmActionDialog>
  );
}
