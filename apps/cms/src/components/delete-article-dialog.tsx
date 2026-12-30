import type { ArticleSummary } from "@cms/api-contract/schemas";
import { BacklinkImpactList, type BacklinkPreparation } from "@/components/backlink-impact-list";
import { ConfirmActionDialog, type ConfirmPreparation } from "@/components/confirm-action-dialog";
import { NETWORK_ERROR_MESSAGE } from "@/lib/api-error-display";

export type DeleteArticleOutcome =
  | { kind: "success"; commitSha: string }
  | { kind: "error"; message: string; stale?: boolean };

interface DeleteArticleDialogProps {
  disabled: boolean;
  articleId?: string;
  articleTitle?: string;
  onPrepare: () => Promise<BacklinkPreparation>;
  onDelete: () => Promise<DeleteArticleOutcome>;
}

export function DeleteArticleDialog({
  disabled,
  articleId,
  articleTitle,
  onPrepare,
  onDelete,
}: DeleteArticleDialogProps) {
  const prepare = async (): Promise<ConfirmPreparation<ArticleSummary[]>> => {
    const preparation = await onPrepare();
    return preparation.kind === "ready"
      ? { kind: "ready", value: preparation.backlinks }
      : preparation;
  };

  return (
    <ConfirmActionDialog
      triggerLabel="削除"
      disabled={disabled}
      heading="記事を削除"
      targetLabel={articleTitle?.trim() ? articleTitle : articleId}
      description="main から記事を削除します。削除した記事は「破棄・削除済み」から復元できる。公開済みの画像は削除しない。"
      preparingLabel="未同期の変更を保存して確認中…"
      prepareErrorMessage="バックリンクを取得できませんでした。"
      actionErrorMessage={NETWORK_ERROR_MESSAGE}
      successLabel="削除しました"
      confirmLabel="削除する"
      confirmingLabel="削除中…"
      confirmVariant="destructive"
      onPrepare={prepare}
      onAction={onDelete}
    >
      {(backlinks) => <BacklinkImpactList backlinks={backlinks} />}
    </ConfirmActionDialog>
  );
}
