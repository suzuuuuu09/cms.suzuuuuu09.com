import {
  acceptCompletion,
  autocompletion,
  type Completion,
  type CompletionContext,
  completionStatus,
} from "@codemirror/autocomplete";
import {
  type ArticleSummary,
  matchesArticleFilter,
  PUBLIC_SITE_ORIGIN,
  publicPathOf,
} from "@cms/api-contract/schemas";
import { Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { isInCode } from "@/lib/markdown-commands";

const MAX_OPTIONS = 20;

/**
 * R-26: typing `[[` offers the other articles. Picking one replaces the `[[`
 * with the article's full URL rather than keeping a WikiLink: existing articles
 * refer to each other that way (the site turns a URL on its own line into a
 * link card), while `[[name]]` would become a broken relative link there.
 */
export function articleReferenceCompletion(source: () => ArticleSummary[]) {
  return [
    autocompletion({
      override: [(context) => completeArticleReference(context, source())],
    }),
    acceptBeforeListEnter,
    pickerTheme,
  ];
}

export function completeArticleReference(context: CompletionContext, articles: ArticleSummary[]) {
  const typed = context.matchBefore(/\[\[[^\]\n]*$/);
  // In code, `[[` is just text the article shows.
  if (!typed || isInCode(context.state, context.pos)) {
    return null;
  }

  const query = typed.text.slice(2);
  const options: Completion[] = articles
    .filter((article) => matchesArticleFilter(article, { query }))
    .flatMap((article) => {
      const path = publicPathOf(article);
      return path ? [{ article, path }] : [];
    })
    .slice(0, MAX_OPTIONS)
    .map(({ article, path }) => ({
      label: article.title || article.id,
      // Still offered, since a post and the work it covers are often written
      // together, but marked: the URL stays dead until the article is published.
      detail: article.status === "published" ? path : `${path}（未公開）`,
      type: "text",
      apply: (view: EditorView, _completion: Completion, from: number, to: number) =>
        insertReferenceLine(view, from - 2, to, `${PUBLIC_SITE_ORIGIN}${path}`),
    }));

  return {
    from: typed.from + 2,
    options,
    // The source filters by ID and slug too, which the built-in matcher cannot see.
    filter: false,
  };
}

// The site makes a link card only from a URL alone on its line, so text on
// either side is pushed onto lines of its own.
function insertReferenceLine(view: EditorView, from: number, to: number, url: string) {
  const { state } = view;

  // Bracket auto-closing may have added `]]`, which would be left dangling.
  const end = state.sliceDoc(to, to + 2) === "]]" ? to + 2 : to;
  const line = state.doc.lineAt(from);
  const before = state.sliceDoc(line.from, from).trim() === "" ? "" : "\n";
  const after = state.sliceDoc(end, line.to).trim() === "" ? "" : "\n";
  const insert = `${before}${url}${after}`;

  view.dispatch({
    changes: { from, to: end, insert },
    selection: { anchor: from + before.length + url.length },
  });
}

/*
 * Atomic Editor's list continuation also binds Enter at the highest keymap
 * precedence and comes first, so inside a list item Enter started a new item
 * instead of picking the article. Keymaps run from one default-precedence
 * keydown handler, so a highest-precedence handler gets the key before them.
 */
const acceptBeforeListEnter = Prec.highest(
  EditorView.domEventHandlers({
    keydown(event, view) {
      if (
        event.key !== "Enter" ||
        event.isComposing ||
        event.shiftKey ||
        completionStatus(view.state) !== "active"
      ) {
        return false;
      }

      const accepted = acceptCompletion(view);
      if (accepted) {
        event.preventDefault();
      }
      return accepted;
    },
  }),
);

// CodeMirror's defaults are monospace with an italic detail and a fixed dark
// highlight, which cut paths short on a phone and ignore the light theme.
const pickerTheme = EditorView.theme({
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "inherit",
    maxWidth: "min(28rem, calc(100vw - 2rem))",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    background: "var(--accent)",
    color: "var(--accent-foreground)",
  },
  ".cm-completionDetail": {
    fontStyle: "normal",
    fontSize: "0.85em",
    opacity: "0.7",
  },
});
