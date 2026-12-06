import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vite-plus/test";
import { readOutline } from "@/components/outline-panel";

function outlineOf(doc: string) {
  const state = EditorState.create({ doc, extensions: [markdown()] });
  ensureSyntaxTree(state, state.doc.length, 1000);
  return readOutline(state).map(({ level, text }) => ({ level, text }));
}

describe("article outline", () => {
  it("lists headings in order with their levels", () => {
    expect(outlineOf("## 概要\n本文\n### 詳細 ###\n## まとめ\n")).toEqual([
      { level: 2, text: "概要" },
      { level: 3, text: "詳細" },
      { level: 2, text: "まとめ" },
    ]);
  });

  it("ignores lines starting with # inside code blocks", () => {
    expect(outlineOf("```bash\n# コメント\n```\n## 見出し\n")).toEqual([
      { level: 2, text: "見出し" },
    ]);
  });

  it("includes underlined headings", () => {
    expect(outlineOf("見出し\n===\n")).toEqual([{ level: 1, text: "見出し" }]);
  });
  it("joins the lines of an underlined heading and keeps a # in its text", () => {
    expect(outlineOf("長い\n見出し\n---\n\nIssue #\n===\n")).toEqual([
      { level: 2, text: "長い 見出し" },
      { level: 1, text: "Issue #" },
    ]);
  });
});
