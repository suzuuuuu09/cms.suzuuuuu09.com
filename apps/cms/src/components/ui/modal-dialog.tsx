import { X } from "lucide-react";
import { type DialogHTMLAttributes, type RefObject, useRef } from "react";
import { Button } from "@/components/ui/button";
import { DIALOG_CLASS } from "@/components/ui/styles";

interface ModalDialogProps extends Omit<DialogHTMLAttributes<HTMLDialogElement>, "className"> {
  dialogRef: RefObject<HTMLDialogElement | null>;
  /** A request is running whose outcome closing would hide. */
  closeDisabled: boolean;
  /** Runs for the X and a click outside; defaults to closing at once. */
  onRequestClose?: () => void;
}

/** A modal that closes the same three ways everywhere: the X, a click outside, and Esc. */
export function ModalDialog({
  dialogRef,
  closeDisabled,
  onRequestClose = () => dialogRef.current?.close(),
  children,
  ...props
}: ModalDialogProps) {
  // Dragging a text selection out of a field also ends in a click on the
  // dialog, so only a press that began outside counts as one.
  const pressedOutsideRef = useRef(false);

  return (
    <dialog
      ref={dialogRef}
      onCancel={(event) => {
        if (closeDisabled) {
          event.preventDefault();
        }
      }}
      onPointerDown={(event) => {
        pressedOutsideRef.current = event.target === event.currentTarget;
      }}
      // The content fills the dialog, so a click on the dialog itself hit the backdrop.
      onClick={(event) => {
        if (event.target === event.currentTarget && pressedOutsideRef.current && !closeDisabled) {
          onRequestClose();
        }
      }}
      className={DIALOG_CLASS}
      {...props}
    >
      {children}
      {/* Last in the DOM so opening still focuses the dialog's first field, not the X. */}
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-2 right-2 text-muted-foreground hover:text-foreground pointer-coarse:w-11"
        disabled={closeDisabled}
        onClick={onRequestClose}
      >
        <X aria-hidden="true" className="h-4 w-4" />
        <span className="sr-only">閉じる</span>
      </Button>
    </dialog>
  );
}
