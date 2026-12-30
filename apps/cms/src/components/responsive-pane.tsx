import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

// Tailwind `lg`, in the same unit so both switch at the same width.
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

// Blocked site data throws here; the panes then simply start in their
// default state and forget the choice, which is harmless.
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
  bottom:
    "motion-sheet-bottom inset-x-0 top-auto bottom-0 h-[85vh] supports-[height:100dvh]:h-[85dvh] w-full max-w-none max-h-none rounded-t-xl border-t bg-card",
};

interface ResponsivePaneProps {
  pane: Pane;
  side: keyof typeof OVERLAY_SIDE;
  label: string;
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
  const returnFocusRef = useRef<Element | null>(null);
  const flipPendingRef = pane.flipPendingRef;

  // A layout effect, so the slide is in place before the resized body paints.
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
