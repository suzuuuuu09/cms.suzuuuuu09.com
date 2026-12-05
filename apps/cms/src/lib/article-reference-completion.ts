import { autocompletion, type Completion, type CompletionContext } from "@codemirror/autocomplete";
import {
  type ArticleSummary,
  matchesArticleFilter,
  PUBLIC_SITE_ORIGIN,
  publicPathOf,
} from "@cms/api-contract/schemas";
import type { EditorView } from "@codemirror/view";

const MAX_OPTIONS = 20;

/**
 * R-26: typing `[[` offers the other articles. Picking one replaces the `[[`
 * with the article's full URL rather than keeping a WikiLink: existing articles
 * refer to each other that way (the site turns a URL on its own line into a
 * link card), while `[[name]]` would become a broken relative link there.
 */
export function articleReferenceCompletion(source: () => ArticleSummary[]) {
  return autocompletion({
    override: [(context) => completeArticleReference(context, source())],
  });
}

export function completeArticleReference(context: CompletionContext, articles: ArticleSummary[]) {
  const typed = context.matchBefore(/\[\[[^\]\n]*$/);
  if (!typed) {
    return null;
  }

  const query = typed.text.slice(2);
  const options: Completion[] = articles
    .filter((article) => matchesArticleFilter(article, { query }))
    .flatMap((article) => {
      const path = publicPathOf(article);
      return path ? [{ article, url: `${PUBLIC_SITE_ORIGIN}${path}` }] : [];
    })
    .slice(0, MAX_OPTIONS)
    .map(({ article, url }) => ({
      label: article.title || article.id,
      detail: url.slice(PUBLIC_SITE_ORIGIN.length),
      type: "text",
      apply: (view: EditorView, _completion: Completion, from: number, to: number) => {
        // Bracket auto-closing may have added `]]`, which would be left dangling.
        const end = view.state.sliceDoc(to, to + 2) === "]]" ? to + 2 : to;
        view.dispatch({
          changes: { from: from - 2, to: end, insert: url },
          selection: { anchor: from - 2 + url.length },
        });
      },
    }));

  return {
    from: typed.from + 2,
    options,
    // The source filters by ID and slug too, which the built-in matcher cannot see.
    filter: false,
  };
}
