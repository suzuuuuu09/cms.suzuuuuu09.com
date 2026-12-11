import type { MouseEvent, ReactNode } from "react";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

/** What loading a confirm dialog's preparation found: the value itself, or why it could not be read. */
export type ConfirmPreparation<T> =
  | { kind: "ready"; value: T }
  | { kind: "error"; message: string };

/**
 * What a confirm dialog's action returned. `stale` marks a preparation the
 * 409 REVISION_CONFLICT made outdated (ADR-082): it is dropped, so the dialog
 * cannot act again until it prepares once more (the retry button does that).
 */
export type ConfirmOutcome =
  | { kind: "success"; commitSha: string }
  | {
      kind: "error";
      message: string;
      stale?: boolean;
      /** Extra detail, or a render function that receives how to close the dialog. */
      detail?: ReactNode | ((close: () => void) => ReactNode);
    };

/** Controls handed to the preparation body so it can offer a way out of the dialog. */
export interface ConfirmDialogControls {
  close: () => void;
}

type ConfirmActionError = Extract<ConfirmOutcome, { kind: "error" }>;

interface ConfirmActionDialogProps<T> {
  triggerLabel: string;
  disabled: boolean;
  heading: string;
  /** The article being acted on (its title, or its ID when untitled); shown under the heading when given. */
  targetLabel?: string;
  description: string;
  preparingLabel: string;
  /** Shown when `onPrepare` throws instead of returning an error. */
  prepareErrorMessage: string;
  /** Shown when `onAction` throws instead of returning an error. */
  actionErrorMessage: string;
  /** Precedes the short commit SHA in the success line, e.g. `削除しました`. */
  successLabel: string;
  confirmLabel: string;
  confirmingLabel: string;
  confirmVariant?: "destructive";
  /** Extra condition on the preparation, beyond it having loaded. */
  canConfirm?: (preparation: T) => boolean;
  onPrepare: () => Promise<ConfirmPreparation<T>>;
  onAction: () => Promise<ConfirmOutcome>;
  children: (preparation: T, controls: ConfirmDialogControls) => ReactNode;
}

/**
 * The shared skeleton of the publish, unpublish, and delete confirmations
 * (ADR-082): trigger, preparation on open, Esc guarded while busy, and the
 * cancel/confirm footer. Each action keeps only its text and preparation body.
 */
export function ConfirmActionDialog<T>({
  triggerLabel,
  disabled,
  heading,
  targetLabel,
  description,
  preparingLabel,
  prepareErrorMessage,
  actionErrorMessage,
  successLabel,
  confirmLabel,
  confirmingLabel,
  confirmVariant,
  canConfirm,
  onPrepare,
  onAction,
  children,
}: ConfirmActionDialogProps<T>) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  // The browser returns focus to the opener only when it held focus, which a
  // mouse or touch tap does not guarantee; remembering it makes closing land
  // back on the trigger on every path (button, Esc, or a body's close control).
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const headingId = useId();
  const descriptionId = useId();
  const [preparation, setPreparation] = useState<T | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<ConfirmActionError | null>(null);
  const [successSha, setSuccessSha] = useState<string | null>(null);

  const busy = preparing || submitting;

  const closeDialog = () => dialogRef.current?.close();

  // Shared by opening and by the retry after a failed preparation, so a
  // failure (or a stale preparation) can be re-checked without closing and
  // reopening the dialog to find the trigger again.
  const runPrepare = async () => {
    setPreparing(true);
    setError(null);
    setActionError(null);
    try {
      const prepared = await onPrepare();
      if (prepared.kind === "ready") {
        setPreparation(prepared.value);
      } else {
        setError(prepared.message);
      }
    } catch {
      setError(prepareErrorMessage);
    } finally {
      setPreparing(false);
    }
  };

  const open = (event: MouseEvent<HTMLButtonElement>) => {
    openerRef.current = event.currentTarget;
    setPreparation(null);
    setError(null);
    setActionError(null);
    setSuccessSha(null);
    dialogRef.current?.showModal();
    void runPrepare();
  };

  const handleAction = async () => {
    setSubmitting(true);
    setActionError(null);
    try {
      const outcome = await onAction();
      if (outcome.kind === "success") {
        setSuccessSha(outcome.commitSha);
      } else {
        setActionError(outcome);
        // The revision moved, so what was prepared describes an older article.
        if (outcome.stale) {
          setPreparation(null);
        }
      }
    } catch {
      setActionError({ kind: "error", message: actionErrorMessage });
    } finally {
      setSubmitting(false);
    }
  };

  const canAct =
    preparation !== null &&
    (canConfirm === undefined || canConfirm(preparation)) &&
    !busy &&
    successSha === null;

  // A preparation that failed, or one a revision conflict made stale, has
  // nothing to confirm until it is taken again.
  const showRetry = !busy && successSha === null && (error !== null || actionError?.stale === true);

  return (
    <>
      <Button size="sm" variant="outline" className="h-6" disabled={disabled} onClick={open}>
        {triggerLabel}
      </Button>

      <dialog
        ref={dialogRef}
        aria-labelledby={headingId}
        aria-describedby={descriptionId}
        onClose={() => openerRef.current?.focus()}
        // Closing now would not stop the preparation or the action request.
        onCancel={(event) => busy && event.preventDefault()}
        className="m-auto w-[min(28rem,calc(100%-2rem))] rounded-lg border border-border bg-background p-4 text-foreground backdrop:bg-black/40"
      >
        <div className="flex flex-col gap-4">
          <h2 id={headingId} className="text-base font-semibold">
            {heading}
          </h2>
          {targetLabel && <p className="break-words text-sm font-medium">{targetLabel}</p>}
          <p id={descriptionId} className="text-xs text-muted-foreground">
            {description}
          </p>

          {preparing && (
            <p role="status" className="text-sm text-muted-foreground">
              {preparingLabel}
            </p>
          )}

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          {preparation !== null && children(preparation, { close: closeDialog })}

          {actionError && (
            <>
              <p role="alert" className="text-sm text-destructive">
                {actionError.message}
              </p>
              {typeof actionError.detail === "function"
                ? actionError.detail(closeDialog)
                : actionError.detail}
            </>
          )}

          {successSha !== null && (
            <p role="status" className="text-sm">
              {successLabel}（{successSha.slice(0, 7)}）
            </p>
          )}

          <div className="flex justify-end gap-2">
            {successSha !== null ? (
              <Button onClick={() => dialogRef.current?.close()}>閉じる</Button>
            ) : (
              <>
                {showRetry && (
                  <Button variant="outline" disabled={busy} onClick={() => void runPrepare()}>
                    再確認する
                  </Button>
                )}
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => dialogRef.current?.close()}
                >
                  キャンセル
                </Button>
                <Button
                  variant={confirmVariant}
                  disabled={!canAct}
                  onClick={() => void handleAction()}
                >
                  {submitting ? confirmingLabel : confirmLabel}
                </Button>
              </>
            )}
          </div>
        </div>
      </dialog>
    </>
  );
}
