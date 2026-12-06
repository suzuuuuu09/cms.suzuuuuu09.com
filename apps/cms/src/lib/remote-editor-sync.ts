import { EditorView, ViewPlugin } from "@codemirror/view";
import { useCallback, useMemo, useRef } from "react";

export function applyMinimalBodyPatch(view: EditorView, nextBody: string) {
  const current = view.state.doc.toString();
  if (current === nextBody) {
    return;
  }

  const minLength = Math.min(current.length, nextBody.length);
  let prefix = 0;
  while (prefix < minLength && current.charCodeAt(prefix) === nextBody.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLength - prefix &&
    current.charCodeAt(current.length - 1 - suffix) ===
      nextBody.charCodeAt(nextBody.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  const scrollTop = view.scrollDOM.scrollTop;
  view.dispatch({
    changes: {
      from: prefix,
      to: current.length - suffix,
      insert: nextBody.slice(prefix, nextBody.length - suffix),
    },
  });
  view.scrollDOM.scrollTop = scrollTop;
}

/**
 * Keeps the CodeMirror view mounted during remote refreshes, defers patches
 * while an IME composition is active, and suppresses onMarkdownChange echoes.
 */
export function useRemoteEditorSync() {
  const editorViewRef = useRef<EditorView | null>(null);
  const pendingRemoteBodyRef = useRef<string | null>(null);
  const applyingRemoteRef = useRef(false);

  const dispatchRemoteBody = useCallback((view: EditorView, nextBody: string) => {
    applyingRemoteRef.current = true;
    try {
      applyMinimalBodyPatch(view, nextBody);
    } finally {
      applyingRemoteRef.current = false;
    }
  }, []);

  const flushPendingRemote = useCallback(() => {
    const view = editorViewRef.current;
    const nextBody = pendingRemoteBodyRef.current;
    if (!view || nextBody === null || view.composing) {
      return;
    }
    pendingRemoteBodyRef.current = null;
    dispatchRemoteBody(view, nextBody);
  }, [dispatchRemoteBody]);

  const flushRef = useRef(flushPendingRemote);
  flushRef.current = flushPendingRemote;

  const applyRemoteBody = useCallback(
    (nextBody: string) => {
      const view = editorViewRef.current;
      if (!view || view.composing) {
        pendingRemoteBodyRef.current = nextBody;
        return;
      }
      pendingRemoteBodyRef.current = null;
      dispatchRemoteBody(view, nextBody);
    },
    [dispatchRemoteBody],
  );

  const remoteSyncExtension = useMemo(
    () =>
      ViewPlugin.define((view) => {
        editorViewRef.current = view;
        const onCompositionEnd = () => {
          queueMicrotask(() => flushRef.current());
        };
        view.contentDOM.addEventListener("compositionend", onCompositionEnd);
        if (pendingRemoteBodyRef.current !== null && !view.composing) {
          queueMicrotask(() => flushRef.current());
        }
        return {
          update() {
            if (!view.composing && pendingRemoteBodyRef.current !== null) {
              queueMicrotask(() => flushRef.current());
            }
          },
          destroy() {
            view.contentDOM.removeEventListener("compositionend", onCompositionEnd);
            if (editorViewRef.current === view) {
              editorViewRef.current = null;
            }
          },
        };
      }),
    [],
  );

  return { remoteSyncExtension, applyRemoteBody, applyingRemoteRef };
}
