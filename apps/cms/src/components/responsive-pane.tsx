import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

// Tailwind `lg`, in the same unit so both switch at the same width. Below
// it, the left nav (w-72) and right pane (w-80) together would squeeze the body to a sliver, so both become overlays (ADR-043).
const DESKTOP_QUERY = "(min-width: 64rem)";

// null until mounted: the page is server-rendered and the server cannot know
// the width, so the first render must not depend on it.
function useIsDesktop(): boolean | null {
  const [isDesktop, setIsDesktop] = useState<boolean | null>(null);

  useEffect(() => {
    const query = window.matchMedia(DESKTOP_QUERY);
    const update = () => setIsDesktop(query.matches);

    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  return isDesktop;
}

// Private windows and blocked site data throw here; the panes then simply
// start in their default state and forget the choice, which is harmless.
// A pane the user never toggled starts in its default state (ADR-100: the
// 記事情報 pane starts closed so the body has the screen to itself).
function readStoredOpen(storageKey: string, defaultOpen: boolean): boolean {
  try {
    const stored = localStorage.getItem(storageKey);
    return stored === null ? defaultOpen : stored !== "closed";
  } catch {
    return defaultOpen;
  }
}

function storeOpen(storageKey: string, open: boolean) {
  try {
    localStorage.setItem(storageKey, open ? "open" : "closed");
  } catch {}
}

// Opening or closing a docked pane changes the body column's width in one
// jump. The centre is captured while the old layout is still on screen (in
// setOpen, before React commits) and the column is slid from there to its new
// centre in a layout effect, i.e. before the next paint. The capture reads
// the rendered box, so a toggle during an in-flight slide continues from the
// position now visible instead of restarting. Restoring the stored state on
// load never goes through setOpen, so it never animates; neither do phone
// overlays, which do not resize the body.
const FLIP_BODY_SELECTOR = "[data-pane-flip-body]";
let activeFlipAnimation: Animation | null = null;

function capturePaneFlipStart(): number | null {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return null;
  }
  const target = document.querySelector<HTMLElement>(FLIP_BODY_SELECTOR);
  if (!target || typeof target.animate !== "function") {
    return null;
  }
  const rect = target.getBoundingClientRect();
  return rect.width === 0 ? null : rect.left + rect.width / 2;
}

function animatePaneBodyFlip(startCenter: number) {
  const target = document.querySelector<HTMLElement>(FLIP_BODY_SELECTOR);
  if (!target) {
    return;
  }
  activeFlipAnimation?.cancel();
  activeFlipAnimation = null;
  const rect = target.getBoundingClientRect();
  if (rect.width === 0) {
    return;
  }
  const delta = startCenter - (rect.left + rect.width / 2);
  if (Math.abs(delta) < 1) {
    return;
  }
  const animation = target.animate(
    [{ transform: `translateX(${delta}px)` }, { transform: "translateX(0px)" }],
    { duration: 260, easing: "cubic-bezier(0.77, 0, 0.175, 1)" },
  );
  activeFlipAnimation = animation;
  // A finished slide must not leave a transform behind: CodeMirror measures
  // the editor through the box this transform would offset.
  const clear = () => {
    if (activeFlipAnimation === animation) {
      activeFlipAnimation = null;
    }
    animation.cancel();
  };
  void animation.finished.then(clear).catch(clear);
}

/**
 * Desktop open/closed is remembered per device; the phone overlay always
 * starts closed so the body gets the whole screen.
 */
export function usePane(
  storageKey: string,
  { defaultOpen = true }: { defaultOpen?: boolean } = {},
) {
  const isDesktop = useIsDesktop();
  const [desktopOpen, setDesktopOpen] = useState(defaultOpen);
  const [overlayOpen, setOverlayOpen] = useState(false);
  // The element that opened the pane, recorded at click time. Reading
  // document.activeElement when the overlay opens is not enough: a tap on
  // iOS Safari does not focus the tapped button, so it still points at the
  // body and the return focus would have nowhere to go.
  const openerRef = useRef<HTMLElement | null>(null);
  const flipPendingRef = useRef<number | null>(null);

  // Layout effect: applied before the first paint, so a pane the user closed
  // does not flash open. Reading during render would mismatch the server HTML.
  useLayoutEffect(
    () => setDesktopOpen(readStoredOpen(storageKey, defaultOpen)),
    [storageKey, defaultOpen],
  );

  const isOverlay = isDesktop === false;

  // Widening removes an open dialog without a close event; without this reset
  // it would pop open again the next time the screen narrows.
  useEffect(() => {
    if (!isOverlay) {
      setOverlayOpen(false);
    }
  }, [isOverlay]);

  const open = isOverlay ? overlayOpen : desktopOpen;

  const setOpen = (next: boolean, opener?: HTMLElement | null) => {
    if (next && opener) {
      openerRef.current = opener;
    }
    if (isOverlay) {
      setOverlayOpen(next);
      return;
    }
    // Captured only for a real change: a redundant setOpen must not leave a
    // stale centre that a later, unrelated toggle would animate from.
    flipPendingRef.current = next !== desktopOpen ? capturePaneFlipStart() : null;
    setDesktopOpen(next);
    storeOpen(storageKey, next);
  };

  // Passed straight to a button's onClick, which supplies the event whose
  // currentTarget is the toggle button itself — recorded even when the
  // tap never focused it (iOS Safari).
  const toggle = (event?: { currentTarget?: EventTarget | null }) => {
    const target = event?.currentTarget;
    setOpen(!open, !open && target instanceof HTMLElement ? target : undefined);
  };

  return { isOverlay, open, setOpen, toggle, openerRef, flipPendingRef };
}

export type Pane = ReturnType<typeof usePane>;

const OVERLAY_SIDE = {
  left: "motion-sheet-left inset-y-0 right-auto left-0 h-dvh max-h-none w-72 max-w-[85vw] border-r border-sidebar-border bg-sidebar text-sidebar-foreground",
  // A fixed height, so the sheet does not jump in size between short and long
  // content (switching tabs, a two-heading outline).
  bottom:
    "motion-sheet-bottom inset-x-0 top-auto bottom-0 h-[85vh] supports-[height:100dvh]:h-[85dvh] w-full max-w-none max-h-none rounded-t-xl border-t bg-card",
};

interface ResponsivePaneProps {
  pane: Pane;
  side: keyof typeof OVERLAY_SIDE;
  label: string;
  /** Layout of the docked desktop pane (width, border). */
  className: string;
  /**
   * Where focus goes when the overlay opens, as a selector scoped to the
   * dialog. Without it the browser puts focus on the first focusable
   * element, which in the article list drawer is the New Article button
   * rather than the list itself.
   */
  initialFocusSelector?: string;
  children: ReactNode;
}

export function ResponsivePane({
  pane,
  side,
  label,
  className,
  initialFocusSelector,
  children,
}: ResponsivePaneProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  // Captured before showModal so closing can put focus back on the button
  // that opened the pane, instead of dropping it on the body.
  const returnFocusRef = useRef<Element | null>(null);
  const flipPendingRef = pane.flipPendingRef;

  // Consumes the centre setOpen captured for this toggle. A layout effect, so
  // the slide is in place before the resized body paints.
  useLayoutEffect(() => {
    const startCenter = flipPendingRef.current;
    if (startCenter === null) {
      return;
    }
    flipPendingRef.current = null;
    if (!pane.isOverlay) {
      animatePaneBodyFlip(startCenter);
    }
  }, [pane.open, pane.isOverlay, flipPendingRef]);

  // showModal gives focus trapping, Esc and the backdrop without a dialog library.
  // isOverlay is a dependency because the dialog element only exists once it is true.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (pane.open && !dialog.open) {
      const recordedOpener = pane.openerRef.current;
      returnFocusRef.current =
        recordedOpener && recordedOpener.isConnected ? recordedOpener : document.activeElement;
      dialog.showModal();
      if (initialFocusSelector) {
        const target =
          dialog.querySelector<HTMLElement>(initialFocusSelector) ??
          dialog.querySelector<HTMLElement>('input[type="search"]');
        target?.focus();
      }
    } else if (!pane.open && dialog.open) {
      dialog.close();
      const previous = returnFocusRef.current;
      if (previous instanceof HTMLElement && previous.isConnected) {
        try {
          previous.focus();
        } catch {}
      }
    }
  }, [pane.open, pane.isOverlay, initialFocusSelector]);

  if (!pane.isOverlay) {
    // Before the width is known, `hidden lg:flex` decides alone, so a desktop
    // never flashes the phone layout and a phone never flashes the pane.
    // A collapsed pane is hidden rather than unmounted so its content keeps
    // local state such as the frontmatter panel's YAML mode.
    // `relative` keeps absolute children (sr-only text) scrolling inside the pane;
    // otherwise they extend the document and the whole page scrolls past its end.
    return (
      <aside
        aria-label={label}
        data-side={side === "left" ? "left" : "right"}
        hidden={!pane.open}
        className={cn(
          "motion-pane relative hidden shrink-0 flex-col",
          pane.open && "lg:flex",
          className,
        )}
      >
        {children}
      </aside>
    );
  }

  return (
    <dialog
      ref={dialogRef}
      aria-label={label}
      // Esc and close() both end here, keeping React state in step. React passes
      // a nested dialog's close (the create dialog in the nav) up to this one too.
      onClose={(event) => {
        if (event.target === event.currentTarget) {
          pane.setOpen(false);
        }
      }}
      // A click landing on the dialog itself (not its content) hit the backdrop.
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          pane.setOpen(false);
        }
      }}
      className={cn(
        "fixed m-0 overflow-y-auto overscroll-contain border-border bg-background p-0 text-foreground shadow-lg backdrop:bg-black/40",
        OVERLAY_SIDE[side],
      )}
    >
      <div className="flex min-h-full flex-col">
        {/* Visual handle only: drag-to-close is not wired up, the X / Esc / backdrop tap still close it. */}
        {side === "bottom" && (
          <div
            aria-hidden="true"
            className="mx-auto mt-2 h-1 w-10 rounded-full bg-border lg:hidden"
          />
        )}
        {children}
      </div>
    </dialog>
  );
}
