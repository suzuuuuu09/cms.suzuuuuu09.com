import { Transaction } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { useCallback, useMemo, useRef } from "react";

const COMPOSITION_CHECK_INTERVAL_MS = 100;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function applyMinimalBodyPatch(view: EditorView, nextBody: string) {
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

  if (prefix > 0 && isHighSurrogate(current.charCodeAt(prefix - 1))) {
    prefix -= 1;
  }
  if (suffix > 0 && isLowSurrogate(current.charCodeAt(current.length - suffix))) {
    suffix -= 1;
  }

  const scrollTop = view.scrollDOM.scrollTop;
  view.dispatch({
    changes: {
      from: prefix,
      to: current.length - suffix,
      insert: nextBody.slice(prefix, nextBody.length - suffix),
    },
    annotations: Transaction.addToHistory.of(false),
  });
  view.scrollDOM.scrollTop = scrollTop;
}

export function useRemoteEditorSync() {
  const editorViewRef = useRef<EditorView | null>(null);
  const deferredTasksRef = useRef<Array<() => void>>([]);
  const applyingRemoteRef = useRef(false);
  const compositionCheckRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  const flushDeferredTasks = useCallback(() => {
    const view = editorViewRef.current;
    while (view && !view.composing && deferredTasksRef.current.length > 0) {
      deferredTasksRef.current.shift()?.();
    }

    // Not driven by compositionend: Android Chrome never sends it to the
    // editor's DOM, and elsewhere it can arrive before CodeMirror has read the
    // committed text, which a patch dispatched at that point would drop.
    clearTimeout(compositionCheckRef.current);
    if (view?.composing && deferredTasksRef.current.length > 0) {
      compositionCheckRef.current = setTimeout(
        () => flushRef.current(),
        COMPOSITION_CHECK_INTERVAL_MS,
      );
    }
  }, []);

  const flushRef = useRef(flushDeferredTasks);
  flushRef.current = flushDeferredTasks;

  const runWhenNotComposing = useCallback((task: () => void) => {
    deferredTasksRef.current.push(task);
    flushRef.current();
  }, []);

  const applyRemoteBody = useCallback(
    (nextBody: string) => {
      runWhenNotComposing(() => {
        const view = editorViewRef.current;
        if (!view) {
          return;
        }
        applyingRemoteRef.current = true;
        try {
          applyMinimalBodyPatch(view, nextBody);
        } finally {
          applyingRemoteRef.current = false;
        }
      });
    },
    [runWhenNotComposing],
  );

  const remoteSyncExtension = useMemo(
    () =>
      ViewPlugin.define((view) => {
        editorViewRef.current = view;
        if (deferredTasksRef.current.length > 0 && !view.composing) {
          queueMicrotask(() => flushRef.current());
        }
        return {
          update() {
            if (!view.composing && deferredTasksRef.current.length > 0) {
              queueMicrotask(() => flushRef.current());
            }
          },
          destroy() {
            if (editorViewRef.current === view) {
              editorViewRef.current = null;
            }
          },
        };
      }),
    [],
  );

  const isComposing = useCallback(() => editorViewRef.current?.composing ?? false, []);

  return {
    remoteSyncExtension,
    applyRemoteBody,
    applyingRemoteRef,
    runWhenNotComposing,
    isComposing,
  };
}
