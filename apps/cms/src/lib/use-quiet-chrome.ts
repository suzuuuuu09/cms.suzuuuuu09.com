import { type RefObject, useEffect } from "react";

const FINE_POINTER_QUERY = "(hover: hover) and (pointer: fine)";
const TYPING_ATTRIBUTE = "data-quiet-typing";
const POINTER_DISTANCE = 6;

function isTypingKey(event: KeyboardEvent): boolean {
  // Japanese input arrives as composition keys ("Process"), which count too.
  if (event.isComposing || event.key === "Process") {
    return true;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  return (
    event.key.length === 1 ||
    event.key === "Enter" ||
    event.key === "Backspace" ||
    event.key === "Delete"
  );
}

export function useQuietChrome(rootRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof window.matchMedia !== "function") {
      return;
    }
    const query = window.matchMedia(FINE_POINTER_QUERY);
    let lastX: number | null = null;
    let lastY: number | null = null;

    const wake = () => {
      if (root.hasAttribute(TYPING_ATTRIBUTE)) {
        root.removeAttribute(TYPING_ATTRIBUTE);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!query.matches || !isTypingKey(event)) {
        return;
      }
      const target = event.target;
      if (target instanceof Element && target.closest(".article-scroll")) {
        root.setAttribute(TYPING_ATTRIBUTE, "");
        lastX = null;
        lastY = null;
      }
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!root.hasAttribute(TYPING_ATTRIBUTE)) {
        return;
      }
      if (lastX === null || lastY === null) {
        lastX = event.clientX;
        lastY = event.clientY;
        return;
      }
      if (Math.hypot(event.clientX - lastX, event.clientY - lastY) >= POINTER_DISTANCE) {
        wake();
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(".article-scroll")) {
        wake();
      }
    };

    root.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    root.addEventListener("focusin", onFocusIn);
    query.addEventListener?.("change", wake);
    return () => {
      root.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointermove", onPointerMove);
      root.removeEventListener("focusin", onFocusIn);
      query.removeEventListener?.("change", wake);
      wake();
    };
  }, [rootRef]);
}
