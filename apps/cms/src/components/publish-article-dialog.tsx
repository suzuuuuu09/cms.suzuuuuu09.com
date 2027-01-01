import {
  type DeployStatusResult,
  type FrontmatterIssueInput,
  type PublicationCheckResult,
} from "@cms/api-contract/schemas";
import { useState, useSyncExternalStore } from "react";
import { AnimatedCheck } from "@/components/ui/animated-check";
import {
  ConfirmActionDialog,
  type ConfirmOutcome,
  type ConfirmPreparation,
} from "@/components/confirm-action-dialog";
import { Button } from "@/components/ui/button";
import { ACTION_LINK_CLASS, FIELD_HINT_CLASS } from "@/components/ui/styles";
import { DEPLOY_STATUS_UNKNOWN_REASON, NETWORK_ERROR_MESSAGE } from "@/lib/api-error-display";
import {
  getDeployStatusSnapshot,
  subscribeDeployStatuses,
  watchDeployStatus,
} from "@/lib/deploy-status-store";

export type PublishPreparation =
  | { kind: "ready"; check: PublicationCheckResult }
  | { kind: "error"; message: string };

export type PublishOutcome =
  | { kind: "success"; commitSha: string }
  | { kind: "error"; message: string; stale?: boolean; issues?: FrontmatterIssueInput[] };

export interface PublishOptions {
  resetPublishDate: boolean;
}

interface PublishArticleDialogProps {
  published: boolean;
  disabled: boolean;
  articleId?: string;
  articleTitle?: string;
  onPrepare: () => Promise<PublishPreparation>;
  onPublish: (options: PublishOptions) => Promise<PublishOutcome>;
  onLoadDeployStatus?: (commitSha: string) => Promise<DeployStatusResult>;
}

function issueText(issue: FrontmatterIssueInput): string {
  return issue.field ? `${issue.field}：${issue.message}` : issue.message;
}

export function PublishArticleDialog({
  published,
  disabled,
  articleId,
  articleTitle,
  onPrepare,
  onPublish,
  onLoadDeployStatus,
}: PublishArticleDialogProps) {
  const [publishedSha, setPublishedSha] = useState<string | null>(null);
  const [resetPublishDate, setResetPublishDate] = useState(false);
  const deploySnapshot = useSyncExternalStore(
    subscribeDeployStatuses,
    getDeployStatusSnapshot,
    getDeployStatusSnapshot,
  );
  const deployKey = articleId ?? publishedSha ?? undefined;
  const deployEntry = deployKey ? deploySnapshot.get(deployKey) : undefined;
  const deployStatus =
    deployEntry && deployEntry.commitSha === publishedSha ? deployEntry.status : null;

  const prepare = async (): Promise<ConfirmPreparation<PublicationCheckResult>> => {
    setPublishedSha(null);
    setResetPublishDate(false);
    const preparation = await onPrepare();
    return preparation.kind === "ready" ? { kind: "ready", value: preparation.check } : preparation;
  };

  const datesSetByReset = ["publishDate", "updateDate"];
  const blockingIssues = (check: PublicationCheckResult) =>
    resetPublishDate
      ? check.frontmatterIssues.filter((issue) => !datesSetByReset.includes(issue.field ?? ""))
      : check.frontmatterIssues;

  const publish = async (): Promise<ConfirmOutcome> => {
    const outcome = await onPublish({ resetPublishDate });
    if (outcome.kind === "success") {
      setPublishedSha(outcome.commitSha);
      if (onLoadDeployStatus) {
        watchDeployStatus(articleId ?? outcome.commitSha, outcome.commitSha, onLoadDeployStatus);
      }
      return outcome;
    }
    const issues = outcome.issues;
    return {
      kind: "error",
      message: outcome.message,
      ...(outcome.stale ? { stale: true } : {}),
      ...(issues && issues.length > 0
        ? {
            detail: (close: () => void) => (
              <div className="flex flex-col items-start gap-1">
                <h3 className="text-sm font-semibold">公開できない理由</h3>
                <ul className="list-disc pl-5 text-sm text-destructive">
                  {issues.map((issue, index) => (
                    <li key={index}>{issueText(issue)}</li>
                  ))}
                </ul>
                <Button type="button" variant="outline" size="sm" onClick={close}>
                  閉じて Frontmatter を直す
                </Button>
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
      targetLabel={articleTitle?.trim() ? articleTitle : articleId}
      description={
        published
          ? "下書きの内容を main に反映し、公開を更新します。"
          : "記事を main に反映して公開します。"
      }
      preparingLabel="未同期の変更を保存して確認中…"
      prepareErrorMessage={NETWORK_ERROR_MESSAGE}
      actionErrorMessage={NETWORK_ERROR_MESSAGE}
      successLabel="main に反映しました"
      confirmLabel={published ? "更新を公開" : "公開する"}
      confirmingLabel="公開中…"
      canConfirm={(check) => blockingIssues(check).length === 0 && check.missingAssets.length === 0}
      onPrepare={prepare}
      onAction={publish}
    >
      {(check, controls) => (
        <>
          {check.keptPublishDate !== undefined && publishedSha === null && (
            <label className="flex min-h-11 items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1 shrink-0"
                checked={resetPublishDate}
                disabled={controls.submitting}
                onChange={(event) => setResetPublishDate(event.target.checked)}
              />
              <span className="flex min-w-0 flex-col">
                公開日を今日にする
                <span className={`${FIELD_HINT_CLASS} break-words`}>
                  選ばないと {check.keptPublishDate} のままです。
                </span>
              </span>
            </label>
          )}

          {blockingIssues(check).length > 0 && (
            <div className="flex flex-col items-start gap-1">
              <h3 className="text-sm font-semibold">公開できない理由</h3>
              <ul className="list-disc pl-5 text-sm text-destructive">
                {blockingIssues(check).map((issue, index) => (
                  <li key={index}>{issueText(issue)}</li>
                ))}
              </ul>
              <Button type="button" variant="outline" size="sm" onClick={controls.close}>
                閉じて Frontmatter を直す
              </Button>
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
                  <li key={key} className="break-all">
                    {key}
                  </li>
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
                  <li key={key} className="break-all">
                    {key}
                  </li>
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
                <p role="status" className="inline-flex items-center gap-1 text-sm text-success">
                  <AnimatedCheck className="h-4 w-4 shrink-0" />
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
                      className={ACTION_LINK_CLASS}
                    >
                      GitHub の実行を見る
                    </a>
                  )}
                  再試行は GitHub の画面で行えます。
                </p>
              )}
              {deployStatus?.status === "unknown" && (
                <p role="status" className="text-sm text-muted-foreground">
                  デプロイの状態は取得できませんでした。{DEPLOY_STATUS_UNKNOWN_REASON}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </ConfirmActionDialog>
  );
}
