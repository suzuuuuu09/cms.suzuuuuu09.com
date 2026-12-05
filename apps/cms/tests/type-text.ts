import { EditorView } from "@codemirror/view";

// A plain dispatch would bypass the input handlers (bracket closing, list and
// emphasis helpers) that can rewrite text while typing, so route each character
// through them the way keyboard input does.
export function typeText(view: EditorView, text: string) {
  for (const character of text) {
    const { from, to } = view.state.selection.main;
    const insert = () =>
      view.state.update({
        changes: { from, to, insert: character },
        selection: { anchor: from + character.length },
        userEvent: "input.type",
      });

    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((handler) => handler(view, from, to, character, insert));
    if (!handled) {
      view.dispatch(insert());
    }
  }
}
