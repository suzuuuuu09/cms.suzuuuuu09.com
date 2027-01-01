import type { MouseEvent, ReactNode } from "react";
import { useId, useRef, useState } from "react";
import { AnimatedCheck } from "@/components/ui/animated-check";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import {
  DIALOG_BODY_CLASS,
  DIALOG_FOOTER_CLASS,
  DIALOG_FRAME_CLASS,
  DIALOG_TITLE_CLASS,
  FIELD_ERROR_CLASS,
  FIELD_HINT_CLASS,
} from "@/components/ui/styles";

export type ConfirmPreparation<T> =
  | { kind: "ready"; value: T }
  | { kind: "error"; message: string };

export type ConfirmOutcome =
  | { kind: "success"; commitSha: string }
  | {
      kind: "error";
      message: string;
      stale?: boolean;
      detail?: ReactNode | ((close: () => void) => ReactNode);
    };

export interface ConfirmDialogControls {
  close: () => void;
  submitting: boolean;
}

type ConfirmActionError = Extract<ConfirmOutcome, { kind: "error" }>;

interface ConfirmActionDialogProps<T> {
  triggerLabel: string;
  disabled: boolean;
  heading: string;
  targetLabel?: string;
  description: string;
  preparingLabel: string;
  prepareErrorMessage: string;
  actionErrorMessage: string;
  successLabel: string;
  confirmLabel: string;
  confirmingLabel: string;
  confirmVariant?: "destructive";
  canConfirm?: (preparation: T) => boolean;
  onPrepare: () => Promise<ConfirmPreparation<T>>;
  onAction: () => Promise<ConfirmOutcome>;
  children: (preparation: T, controls: ConfirmDialogControls) => ReactNode;
}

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

  const showRetry = !busy && successSha === null && (error !== null || actionError?.stale === true);

  return (
    <>
      <Button size="sm" variant="outline" disabled={disabled} onClick={open}>
        {triggerLabel}
      </Button>

      <ModalDialog
        dialogRef={dialogRef}
        aria-labelledby={headingId}
        aria-describedby={descriptionId}
        onClose={() => openerRef.current?.focus()}
        // Closing now would not stop the preparation or the action request.
        closeDisabled={busy}
      >
        <div className={DIALOG_FRAME_CLASS}>
          <h2 id={headingId} className={DIALOG_TITLE_CLASS}>
            {heading}
          </h2>

          <div className={DIALOG_BODY_CLASS}>
            {targetLabel && (
              <p className="break-words text-sm font-medium text-foreground">{targetLabel}</p>
            )}
            <p id={descriptionId} className={FIELD_HINT_CLASS}>
              {description}
            </p>

            {preparing && (
              <p role="status" className="text-sm text-muted-foreground">
                {preparingLabel}
              </p>
            )}

            {error && (
              <p role="alert" className={FIELD_ERROR_CLASS}>
                {error}
              </p>
            )}

            {preparation !== null && children(preparation, { close: closeDialog, submitting })}

            {actionError && (
              <>
                <p role="alert" className={FIELD_ERROR_CLASS}>
                  {actionError.message}
                </p>
                {typeof actionError.detail === "function"
                  ? actionError.detail(closeDialog)
                  : actionError.detail}
              </>
            )}

            {successSha !== null && (
              <p role="status" className="inline-flex items-center gap-1 text-sm text-success">
                <AnimatedCheck className="h-4 w-4 shrink-0" />
                {successLabel}（{successSha.slice(0, 7)}）
              </p>
            )}
          </div>

          {successSha === null && (
            <div className={DIALOG_FOOTER_CLASS}>
              <Button variant="outline" disabled={busy} onClick={() => dialogRef.current?.close()}>
                キャンセル
              </Button>
              {showRetry && (
                <Button variant="outline" disabled={busy} onClick={() => void runPrepare()}>
                  再試行
                </Button>
              )}
              <Button
                variant={confirmVariant}
                disabled={!canAct}
                onClick={() => void handleAction()}
              >
                {submitting ? confirmingLabel : confirmLabel}
              </Button>
            </div>
          )}
        </div>
      </ModalDialog>
    </>
  );
}
