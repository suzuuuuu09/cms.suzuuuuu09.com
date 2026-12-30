/** 16px on any touch screen (landscape phones too) so iOS does not zoom in. */
export const FIELD_CLASS =
  "w-full rounded-lg border border-input bg-card px-3 py-[calc(--spacing(2)-1px)] text-base text-foreground placeholder:text-muted-foreground transition-[border-color,box-shadow] duration-150 focus-visible:border-ring focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/24 aria-invalid:border-destructive/60 aria-invalid:focus-visible:ring-destructive/20 disabled:cursor-not-allowed disabled:opacity-64 pointer-fine:text-sm";

export const FIELD_LABEL_CLASS = "text-sm font-medium text-foreground";

export const FIELD_HINT_CLASS = "text-sm text-muted-foreground";

export const FIELD_ERROR_CLASS = "text-sm text-destructive";

export const LIST_ROW_CLASS =
  "flex w-full min-w-0 items-center gap-3 border-b border-l-[3px] border-b-border/60 border-l-transparent px-4 py-3 text-left text-sm text-foreground hover:bg-muted";

export const LIST_ROW_SELECTED_CLASS =
  "border-l-primary bg-accent text-accent-foreground hover:bg-accent";

export const SEGMENT_GROUP_CLASS = "inline-flex gap-0.5 rounded-lg bg-muted p-0.5";

export function segmentClass(selected: boolean): string {
  return selected
    ? "rounded-md bg-card px-3 text-sm font-semibold text-foreground shadow-xs hover:bg-card"
    : "rounded-md px-3 text-sm text-muted-foreground hover:bg-transparent hover:text-foreground";
}

export function tabClass(selected: boolean, showOwnBand = true): string {
  return selected
    ? `-mb-px h-10 shrink-0 rounded-none border-b-2 ${showOwnBand ? "border-primary" : "border-transparent"} px-3 text-sm font-medium text-primary hover:bg-transparent`
    : "-mb-px h-10 shrink-0 rounded-none border-b-2 border-transparent px-3 text-sm font-medium text-muted-foreground hover:bg-transparent hover:text-foreground";
}

export const DIALOG_CLASS =
  "motion-dialog fixed inset-x-0 top-auto bottom-0 m-0 w-full max-w-none rounded-t-xl border-t border-border bg-popover p-0 text-popover-foreground shadow-lg backdrop:bg-black/40 sm:inset-0 sm:m-auto sm:w-[min(28rem,calc(100%-2rem))] sm:rounded-xl sm:border";

// vh first for browsers without dvh, which would drop the declaration and let the footer slide off-screen.
export const DIALOG_FRAME_CLASS =
  "flex max-h-[90vh] flex-col supports-[height:100dvh]:max-h-[90dvh] sm:max-h-[85vh] sm:supports-[height:100dvh]:max-h-[85dvh]";

export const DIALOG_TITLE_CLASS = "pr-14 pl-4 pt-4 pb-2 text-base font-semibold";

export const DIALOG_BODY_CLASS =
  "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pb-4 text-sm";

export const DIALOG_FOOTER_CLASS =
  "flex gap-2 border-t border-border px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] *:flex-1 sm:justify-end sm:*:flex-none bg-muted/50 sm:rounded-b-[calc(var(--radius-xl)-1px)]";

export const STICKY_ACTION_BAR_CLASS =
  "sticky bottom-0 -mx-4 mt-auto flex justify-end gap-2 border-t border-border bg-card px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]";

export const ACTION_LINK_CLASS =
  "inline-flex items-center text-primary underline underline-offset-4 pointer-coarse:min-h-11";
