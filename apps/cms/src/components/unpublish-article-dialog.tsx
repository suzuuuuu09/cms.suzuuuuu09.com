import type { ArticleSummary } from "@cms/api-contract/schemas";
import { BacklinkImpactList, type BacklinkPreparation } from "@/components/backlink-impact-list";
import { ConfirmActionDialog, type ConfirmPreparation } from "@/components/confirm-action-dialog";
import { NETWORK_ERROR_MESSAGE } from "@/lib/api-error-display";

export type UnpublishOutcome =
  | { kind: "success"; commitSha: string }
  | { kind: "error"; message: string; stale?: boolean };

interface UnpublishArticleDialogProps {
  disabled: boolean;
  /** The open article's ID; shown in the dialog when it has no title. */
  articleId?: string;
  /** The open article's title; shown in the dialog, falling back to `articleId` when untitled. */
  articleTitle?: string;
  /** Loads the backlinks shown as the impact of unpublishing (ADR-082). */
  onPrepare: () => Promise<BacklinkPreparation>;
  onUnpublish: () => Promise<UnpublishOutcome>;
}

export function UnpublishArticleDialog({
  disabled,
  articleId,
  articleTitle,
  onPrepare,
  onUnpublish,
}: UnpublishArticleDialogProps) {
  const prepare = async (): Promise<ConfirmPreparation<ArticleSummary[]>> => {
    const preparation = await onPrepare();
    return preparation.kind === "ready"
      ? { kind: "ready", value: preparation.backlinks }
      : preparation;
  };

  return (
    <ConfirmActionDialog
      triggerLabel="非公開にする"
      disabled={disabled}
      heading="記事を非公開にする"
      targetLabel={articleTitle?.trim() ? articleTitle : articleId}
      description="main の公開状態を非公開にします。下書きは変更しません。公開済みの画像は削除しません。"
      preparingLabel="バックリンクを確認中…"
      prepareErrorMessage="バックリンクを取得できませんでした。"
      actionErrorMessage={NETWORK_ERROR_MESSAGE}
      successLabel="非公開にしました"
      confirmLabel="非公開にする"
      confirmingLabel="処理中…"
      confirmVariant="destructive"
      onPrepare={prepare}
      onAction={onUnpublish}
    >
      {(backlinks) => <BacklinkImpactList backlinks={backlinks} />}
    </ConfirmActionDialog>
  );
}
