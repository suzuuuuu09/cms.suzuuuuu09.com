import { type Extension, Prec } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { isInCode } from "@/lib/markdown-commands";

// URL paste/drop title fetching (ADR-076, R-16, the Auto Link Title
// behaviour): a lone pasted http(s) URL is inserted as-is first, then
// replaced by `[title](url)` once the server answers. Keeping the URL in
// place while fetching means a failure or an edit needs no undo machinery.

// `[title](url)` with the title's `\`, `[` and `]` escaped so the fetched
// text cannot break out of the link text.
export function markdownLink(title: string, url: string): string {
  const escaped = title.replace(/\\/g, "\\\\").replace(/\[/g, "\\[").replace(/\]/g, "\\]");
  return `[${escaped}](${url})`;
}

/** The trimmed text when it is exactly one whitespace-free http(s) URL. */
function singleHttpUrl(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === "" || /\s/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : null;
}

function urlFromDataTransfer(dataTransfer: DataTransferLike | null): string | null {
  if (!dataTransfer) {
    return null;
  }
  const uriList = safeGetData(dataTransfer, "text/uri-list");
  if (uriList !== null) {
    for (const line of uriList.split(/\r?\n/)) {
      const candidate = line.trim();
      if (candidate === "" || candidate.startsWith("#")) {
        continue;
      }
      const fromList = singleHttpUrl(candidate);
      if (fromList) {
        return fromList;
      }
      break;
    }
  }
  const plain = safeGetData(dataTransfer, "text/plain");
  return plain !== null ? singleHttpUrl(plain) : null;
}

interface DataTransferLike {
  getData(format: string): string;
}

function safeGetData(dataTransfer: DataTransferLike, format: string): string | null {
  try {
    return dataTransfer.getData(format);
  } catch {
    return null;
  }
}

/** A URL range awaiting its title, mapped through edits made meanwhile. */
interface LinkTitleTracker {
  from: number;
  to: number;
  url: string;
}

export type LinkTitleResolver = (url: string) => Promise<string | null>;

/**
 * Paste and drop of a lone URL become a Markdown link once the title is
 * known (ADR-076). Ctrl/Cmd+Shift+V pastes plain, as does pasting inside
 * code or right after `](` or `<`; anything that is not handled returns
 * false so the editor's default paste/drop keeps working. Image files are
 * left to `imagePasteDropExtension`, which runs at higher precedence.
 */
export function linkTitlePasteExtension(resolveTitle: LinkTitleResolver): Extension {
  const trackers: LinkTitleTracker[] = [];
  // Set by a Ctrl/Cmd+Shift+V keydown and consumed by the next paste.
  let plainPaste = false;

  function forget(tracker: LinkTitleTracker): void {
    const index = trackers.indexOf(tracker);
    if (index >= 0) {
      trackers.splice(index, 1);
    }
  }

  function insertUrlAndResolve(view: EditorView, url: string, from: number, to: number): boolean {
    const { state } = view;
    const clampedFrom = Math.max(0, Math.min(from, state.doc.length));
    const clampedTo = Math.max(clampedFrom, Math.min(to, state.doc.length));
    if (isInCode(state, clampedFrom)) {
      return false;
    }
    const before = state.sliceDoc(Math.max(0, clampedFrom - 2), clampedFrom);
    if (before.endsWith("](") || before.endsWith("<")) {
      return false;
    }

    view.dispatch({
      changes: { from: clampedFrom, to: clampedTo, insert: url },
      selection: { anchor: clampedFrom + url.length },
      userEvent: "input",
    });

    const tracker: LinkTitleTracker = {
      from: clampedFrom,
      to: clampedFrom + url.length,
      url,
    };
    trackers.push(tracker);

    void (async () => {
      let title: string | null = null;
      try {
        title = await resolveTitle(url);
      } catch {
        title = null;
      }
      forget(tracker);
      if (!title || title.trim() === "") {
        return;
      }
      try {
        // Only an untouched URL is replaced: if the user edited or deleted
        // it while the title was in flight, their text stays as it is.
        if (view.state.sliceDoc(tracker.from, tracker.to) !== url) {
          return;
        }
        view.dispatch({
          changes: { from: tracker.from, to: tracker.to, insert: markdownLink(title, url) },
          userEvent: "input",
        });
      } catch {
        // The view is gone (editor unmounted while fetching); nothing to do.
      }
    })();

    return true;
  }

  // Keeps pending URL ranges anchored to their text through later edits:
  // the start maps after text inserted at it and the end before text
  // inserted at it, so typing beside the URL shifts it without swallowing
  // the typed text into the tracked range.
  const trackerExtension = ViewPlugin.define(() => ({
    update(update) {
      if (update.changes.empty) {
        return;
      }
      for (const tracker of trackers) {
        tracker.from = update.changes.mapPos(tracker.from, 1);
        tracker.to = update.changes.mapPos(tracker.to, -1);
      }
    },
  }));

  // Above the editor's own paste handling (pasting a URL over a selection
  // would otherwise keep the selection as the link text) but below the
  // image paste/drop extension, which stays Prec.highest (ADR-070).
  const handlers = Prec.high(
    EditorView.domEventHandlers({
      keydown(event) {
        plainPaste =
          (event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "v";
        return false;
      },
      paste(event, view) {
        const plain = plainPaste;
        plainPaste = false;
        if (plain) {
          return false;
        }
        const url = singleHttpUrl(event.clipboardData?.getData("text/plain") ?? "");
        if (!url) {
          return false;
        }
        const range = view.state.selection.main;
        if (!insertUrlAndResolve(view, url, range.from, range.to)) {
          return false;
        }
        event.preventDefault();
        return true;
      },
      drop(event, view) {
        const url = urlFromDataTransfer(event.dataTransfer);
        if (!url) {
          return false;
        }
        const pos =
          view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
          view.state.selection.main.head;
        const clamped = Math.max(0, Math.min(pos, view.state.doc.length));
        const range = view.state.selection.main;
        const ontoSelection = !range.empty && clamped >= range.from && clamped <= range.to;
        if (
          !insertUrlAndResolve(
            view,
            url,
            ontoSelection ? range.from : clamped,
            ontoSelection ? range.to : clamped,
          )
        ) {
          return false;
        }
        event.preventDefault();
        return true;
      },
      dragover(event) {
        // During dragover getData() returns "" (protected mode), so only
        // the advertised types can decide here; drop re-validates the
        // actual data with getData.
        const types = event.dataTransfer?.types ?? [];
        if (!types.includes("text/uri-list") && !types.includes("text/plain")) {
          return false;
        }
        event.preventDefault();
        // Not "handled": text drags inside the editor also carry text/plain,
        // and the editor's own dragover (drop cursor) must still run.
        return false;
      },
    }),
  );

  return [trackerExtension, handlers];
}
