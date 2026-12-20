import { ASSET_KEY_RE as DRAFT_ASSET_KEY_RE } from "@cms/api-contract/assets";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import {
  EditorSelection,
  type EditorState,
  type Extension,
  Prec,
  RangeSetBuilder,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { isInCode } from "@/lib/markdown-commands";

/**
 * Editor display of Obsidian wiki image embeds `![[<file>]]` (ADR-071).
 *
 * This is a decoration only: the source text `![[...]]` is never rewritten.
 * Show the widget below the line that carries the embed, like Atomic
 * Editor's built-in `imageBlocks()` does for `![alt](url)`.
 */

export const PUBLIC_ASSET_BASE_URL = "https://content.suzuuuuu09.com/assets/";

// Same shape the server accepts for a private draft asset key
// (ADR-068/069), shared from the pure api-contract module so the browser
// bundle never reaches a server module.
export { DRAFT_ASSET_KEY_RE };

const IMAGE_EXTENSIONS = new Set(["webp", "png", "jpg", "jpeg", "gif", "avif"]);

const FULL_PARSE_BUDGET_MS = 200;

const EXCLUDED_NODES = new Set(["FencedCode", "CodeBlock", "InlineCode", "Table"]);

export interface ParsedWikiImage {
  basename: string;
  alt: string;
}

/**
 * Parses a wiki image embed. Accepts either the full `![[<target>]]` text
 * or the inner `<target>[|<caption-or-width>]` content.
 *
 * A leading `assets/` prefix is stripped to the basename; any other path
 * (`/`, `..`, backslash) is rejected so an embed can never point outside
 * the flat asset namespace. Only image extensions are accepted.
 */
export function parseWikiImageTarget(input: string): ParsedWikiImage | null {
  // An embed never spans lines; a line break anywhere in the input means
  // the `![[...]]` was split across lines and is not an image embed.
  if (/[\r\n]/.test(input)) {
    return null;
  }
  let raw = input.trim();

  if (raw.startsWith("![[")) {
    if (!raw.endsWith("]]")) {
      return null;
    }
    raw = raw.slice(3, -2);
  }

  const pipe = raw.indexOf("|");
  let targetPart = (pipe === -1 ? raw : raw.slice(0, pipe)).trim();
  const suffix = pipe === -1 ? undefined : raw.slice(pipe + 1);

  if (targetPart.startsWith("assets/")) {
    targetPart = targetPart.slice("assets/".length);
  }

  if (
    !targetPart ||
    targetPart.includes("/") ||
    targetPart.includes("\\") ||
    targetPart.includes("..")
  ) {
    return null;
  }

  const dot = targetPart.lastIndexOf(".");
  if (dot <= 0) {
    return null;
  }
  const extension = targetPart.slice(dot + 1).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension)) {
    return null;
  }

  const basename = targetPart;
  let alt = basename;
  if (suffix !== undefined) {
    const trimmed = suffix.trim();
    // A positive integer alone is Obsidian's width form (`![[photo.png|300]]`),
    // not a caption. Anything else non-empty is the alt text as written.
    const isPositiveInteger = /^\d+$/.test(trimmed) && Number(trimmed) > 0;
    if (trimmed && !isPositiveInteger) {
      alt = trimmed;
    }
  }

  return { basename, alt };
}

/**
 * Ordered candidate URLs for a basename. A draft-shaped basename (ADR-068)
 * is tried through the authenticated same-origin API first and falls back
 * once to the public URL; any other basename never touches `/api/assets`.
 */
export function resolveEditorImageSources(basenameOrParsed: string | ParsedWikiImage): string[] {
  const basename =
    typeof basenameOrParsed === "string" ? basenameOrParsed : basenameOrParsed.basename;
  const publicUrl = `${PUBLIC_ASSET_BASE_URL}${encodeURIComponent(basename)}`;
  if (DRAFT_ASSET_KEY_RE.test(`assets/${basename}`)) {
    return [`/api/assets?key=${encodeURIComponent(`assets/${basename}`)}`, publicUrl];
  }
  return [publicUrl];
}

/** Success URL per basename, or `null` when every candidate failed. */
export const resolvedSourceCache = new Map<string, string | null>();

/** Natural dimensions per source URL, recorded on `load` to pin remounts. */
export const dimensionCache = new Map<string, { w: number; h: number }>();

export function resetEditorImageCachesForTest(): void {
  resolvedSourceCache.clear();
  dimensionCache.clear();
}

class WikiImageWidget extends WidgetType {
  constructor(
    readonly basename: string,
    readonly alt: string,
  ) {
    super();
  }

  eq(other: WikiImageWidget): boolean {
    return other.basename === this.basename && other.alt === this.alt;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-wiki-image";

    const showPlaceholder = () => {
      wrap.replaceChildren();
      const placeholder = document.createElement("div");
      placeholder.className = "cm-wiki-image-placeholder";
      placeholder.textContent = `画像を読み込めません: ${this.basename}`;
      wrap.append(placeholder);
    };

    const cached = resolvedSourceCache.get(this.basename);
    if (cached === null) {
      // Every candidate already failed this session. Remounting (virtual
      // scroll) must not re-request `/api/assets` for a known failure.
      showPlaceholder();
    } else {
      const sources = cached ? [cached] : resolveEditorImageSources(this.basename);
      let currentIndex = -1;
      let img: HTMLImageElement | null = null;

      const trySource = (index: number) => {
        if (index >= sources.length) {
          resolvedSourceCache.set(this.basename, null);
          showPlaceholder();
          return;
        }
        currentIndex = index;
        const src = sources[index] as string;
        const element = document.createElement("img");
        img = element;
        element.alt = this.alt;
        element.loading = "lazy";
        // Public (cross-origin) URLs must not leak the CMS page as referrer.
        // Set it before `src` so the policy is already in place when the
        // load starts.
        if (src.startsWith(PUBLIC_ASSET_BASE_URL)) {
          element.referrerPolicy = "no-referrer";
        }
        element.src = src;
        const dimensions = dimensionCache.get(src);
        if (dimensions) {
          element.width = dimensions.w;
          element.height = dimensions.h;
        } else {
          element.addEventListener("load", () => {
            if (element.naturalWidth > 0 && element.naturalHeight > 0) {
              dimensionCache.set(src, { w: element.naturalWidth, h: element.naturalHeight });
            }
          });
        }
        element.addEventListener("error", () => {
          // Ignore stale errors from a superseded attempt.
          if (currentIndex !== index || img !== element) {
            return;
          }
          wrap.replaceChildren();
          trySource(index + 1);
        });
        element.addEventListener("load", () => {
          if (currentIndex !== index || img !== element) {
            return;
          }
          resolvedSourceCache.set(this.basename, src);
        });
        wrap.replaceChildren(element);
      };

      trySource(0);
    }

    // Clicking the rendered image lands the caret on its source line, like
    // Atomic Editor's image widgets, instead of CM6's nearest-edge default.
    const onPointer = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const pos = view.posAtDOM(wrap);
      if (pos < 0) {
        return;
      }
      const target = Math.max(0, pos - 1);
      // Dispatch first: focusing first re-enters the view through its
      // selection observer while this mousedown is being handled.
      view.dispatch({ selection: { anchor: target }, scrollIntoView: false });
      view.focus();
    };
    wrap.addEventListener("mousedown", onPointer);

    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    return event.type === "mousedown" || event.type === "click";
  }
}

function buildWikiImageBlocks(state: EditorState): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const tree = ensureSyntaxTree(state, state.doc.length, FULL_PARSE_BUDGET_MS) ?? syntaxTree(state);

  // Ranges where `![[...]]` is literal text (code) or owned by another
  // widget (tables), collected from the tree so a match starting inside
  // one is skipped even if `isInCode` would only see its interior.
  const excluded: Array<{ from: number; to: number }> = [];
  tree.iterate({
    enter(node) {
      if (EXCLUDED_NODES.has(node.name)) {
        excluded.push({ from: node.from, to: node.to });
        return false;
      }
    },
  });
  const isExcluded = (pos: number) => excluded.some((range) => range.from <= pos && pos < range.to);

  const text = state.doc.toString();
  const pattern = /!\[\[([^\]\r\n]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const parsed = parseWikiImageTarget(match[1] as string);
    if (!parsed) {
      continue;
    }
    const from = match.index;
    if (isExcluded(from) || isInCode(state, from)) {
      continue;
    }
    const line = state.doc.lineAt(from);
    builder.add(
      line.to,
      line.to,
      Decoration.widget({
        widget: new WikiImageWidget(parsed.basename, parsed.alt),
        block: true,
        // side: 1 places the block widget after the line's content.
        side: 1,
      }),
    );
  }

  return builder.finish();
}

/**
 * Whether a transaction could have added, removed, or moved a wiki image:
 * it overlaps an existing widget, a touched line now contains `![[`, or a
 * touched line (before or after the change) carries a boundary marker
 * (backtick, `~~~`, or `|`) that can open or close a code fence, inline
 * code, or table around an existing embed. Plain typing elsewhere maps
 * the existing decorations instead of a full-document rescan (IME /
 * long-document protection).
 */
function changeAffectsWikiImages(
  tr: {
    state: EditorState;
    startState: EditorState;
    changes: import("@codemirror/state").ChangeSet;
  },
  deco: DecorationSet,
): boolean {
  let affected = false;
  tr.changes.iterChanges((fromA, toA) => {
    if (affected) {
      return;
    }
    deco.between(fromA, toA, () => {
      affected = true;
      return false;
    });
  });
  if (affected) {
    return true;
  }

  const hasBoundaryMarker = (text: string) =>
    text.includes("`") || text.includes("~~~") || text.includes("|");

  // Removing a fence (or table row) on a neighbouring line can put a
  // previously excluded embed back into prose, and breaking an embed
  // itself (deleting its leading `!`) leaves no `![[` behind, so the
  // pre-change lines must be checked too, not only the post-change ones.
  tr.changes.iterChanges((fromA, toA) => {
    if (affected) {
      return;
    }
    const startLine = tr.startState.doc.lineAt(fromA);
    const endLine = toA > startLine.to ? tr.startState.doc.lineAt(toA) : startLine;
    for (let n = startLine.number; n <= endLine.number; n++) {
      const text = tr.startState.doc.line(n).text;
      if (text.includes("![[") || hasBoundaryMarker(text)) {
        affected = true;
        break;
      }
    }
  });
  if (affected) {
    return true;
  }

  const state = tr.state;
  tr.changes.iterChanges((_fromA, _toA, fromB, toB) => {
    if (affected) {
      return;
    }
    const startLine = state.doc.lineAt(fromB);
    const endLine = toB > startLine.to ? state.doc.lineAt(toB) : startLine;
    for (let n = startLine.number; n <= endLine.number; n++) {
      const text = state.doc.line(n).text;
      if (text.includes("![[") || hasBoundaryMarker(text)) {
        affected = true;
        break;
      }
    }
  });
  return affected;
}

const wikiImageBlocksField = StateField.define<DecorationSet>({
  create: (state) => buildWikiImageBlocks(state),
  update(deco, tr) {
    if (!tr.docChanged) {
      return deco;
    }
    if (!changeAffectsWikiImages(tr, deco)) {
      return deco.map(tr.changes);
    }
    return buildWikiImageBlocks(tr.state);
  },
  provide: (field) => EditorView.decorations.from(field),
});

// The shape Atomic Editor's `imageBlocks()` turns into a widget; a line
// whose `![alt](url)` misses it has no image to stand in for it.
const ATOMIC_IMAGE_SOURCE = /^!\[([^\]]*)\]\(([^\s)"']+)(?:\s+["'][^)]*["'])?\)$/;
const WIKI_IMAGE_SOURCE = /^!\[\[([^\]\r\n]+)\]\]$/;

const hiddenImageSourceLine = Decoration.line({ class: "cm-image-source-hidden" });

function rendersAsImage(source: string): boolean {
  if (ATOMIC_IMAGE_SOURCE.test(source)) {
    return true;
  }
  const wiki = WIKI_IMAGE_SOURCE.exec(source);
  return wiki !== null && parseWikiImageTarget(wiki[1] as string) !== null;
}

// Atomic Editor reveals source only on a focused, editable editor, so a
// line it keeps blank must be hidden under the same rule.
function caretLines(view: EditorView): Set<number> {
  const { state } = view;
  const lines = new Set<number>();
  if (!view.hasFocus || state.readOnly) {
    return lines;
  }
  for (const range of state.selection.ranges) {
    const last = state.doc.lineAt(range.to).number;
    for (let n = state.doc.lineAt(range.from).number; n <= last; n++) {
      lines.add(n);
    }
  }
  return lines;
}

/**
 * Hides a line holding nothing but an image while the caret is elsewhere,
 * so only the image shows, as in Obsidian's live preview (ADR-102).
 * Atomic Editor already blanks the source text on such lines; this takes
 * the blank line away too.
 */
function buildHiddenImageSourceLines(view: EditorView): DecorationSet {
  const { state } = view;
  const builder = new RangeSetBuilder<Decoration>();
  const active = caretLines(view);
  let lastLine = 0;

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        if (node.name === "Table") {
          // Images in a table belong to the table widget.
          return false;
        }
        if (node.name !== "Image") {
          return;
        }

        const line = state.doc.lineAt(node.from);
        const source = state.doc.sliceString(node.from, node.to);
        const imageOnly = line.text.trim() === source && rendersAsImage(source);
        if (imageOnly && !active.has(line.number) && line.number > lastLine) {
          builder.add(line.from, line.from, hiddenImageSourceLine);
          lastLine = line.number;
        }
      },
    });
  }

  return builder.finish();
}

const hiddenImageSourceLines = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildHiddenImageSourceLines(view);
    }

    update(update: ViewUpdate) {
      const treeChanged = syntaxTree(update.startState) !== syntaxTree(update.state);
      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        update.focusChanged ||
        update.startState.readOnly !== update.state.readOnly ||
        treeChanged
      ) {
        this.decorations = buildHiddenImageSourceLines(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

/**
 * Stops ArrowUp/ArrowDown on a hidden image line instead of jumping over
 * it: vertical motion goes by screen position, and a hidden line has none,
 * so without this the keyboard could never reveal an image's source.
 */
function stepOntoHiddenImageLine(forward: boolean) {
  return (view: EditorView): boolean => {
    const { selection } = view.state;
    const main = selection.main;
    if (selection.ranges.length !== 1 || !main.empty) {
      return false;
    }

    const doc = view.state.doc;
    const current = doc.lineAt(main.head).number;
    const landed = doc.lineAt(view.moveVertically(main, forward).head).number;
    const hidden = view.plugin(hiddenImageSourceLines)?.decorations;
    if (!hidden) {
      return false;
    }

    // The hidden line nearest the caret, up to and including where the move
    // lands. At the document's edge the move cannot pass a hidden first or
    // last line and stays put, so the line next to the caret is checked then.
    const step = forward ? 1 : -1;
    const stop = landed === current ? current + step : landed;
    for (
      let n = current + step;
      (forward ? n <= stop : n >= stop) && n >= 1 && n <= doc.lines;
      n += step
    ) {
      const line = doc.line(n);
      let isHidden = false;
      hidden.between(line.from, line.from, () => {
        isHidden = true;
        return false;
      });
      if (isHidden) {
        view.dispatch({ selection: EditorSelection.cursor(line.to), scrollIntoView: true });
        return true;
      }
    }
    return false;
  };
}

const hiddenImageLineKeymap = Prec.high(
  keymap.of([
    { key: "ArrowUp", run: stepOntoHiddenImageLine(false) },
    { key: "ArrowDown", run: stepOntoHiddenImageLine(true) },
  ]),
);

/**
 * CodeMirror extension rendering wiki image embeds as block widgets, and
 * folding away the source line of any image while the caret is elsewhere.
 */
export function wikiImageBlocks(): Extension {
  return [wikiImageBlocksField, hiddenImageSourceLines, hiddenImageLineKeymap];
}
