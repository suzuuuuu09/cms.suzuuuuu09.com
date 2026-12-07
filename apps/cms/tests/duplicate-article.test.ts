import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { draftRefName } from "@/server/github/ref-names";
import { createMockArticleHandlers } from "@/server/mock/article-store";
import { FakeGitHub } from "./fake-github";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

const SOURCE_ID = "blog/hello.md";
const SOURCE_FILE = [
  "---",
  "title: Hello",
  "slug: hello",
  "isPublish: true",
  "publishDate: 2026-01-02",
  "updateDate:",
  "publishedOnce: true",
  "---",
  "See [[hello]].",
  "",
].join("\n");

function setup(files: Record<string, string> = {}) {
  const github = new FakeGitHub({ [SOURCE_ID]: SOURCE_FILE, ...files });
  return { github, handlers: createGitHubArticleHandlers(github) };
}

describe("duplicating an article on GitHub", () => {
  it("starts an unpublished draft with its own lifecycle and leaves the source alone", async () => {
    const { github, handlers } = setup();
    const source = await handlers.getArticle(web, { id: SOURCE_ID, ref: "draft" });

    const copy = await handlers.duplicateArticle(web, {
      id: SOURCE_ID,
      revision: source.revision,
      slug: "hello-again",
    });

    expect(copy).toMatchObject({
      id: "blog/hello-again.md",
      slug: "hello-again",
      title: "Hello",
      status: "draft",
      hasDraft: true,
      body: source.body,
      frontmatterRaw:
        "title: Hello\nslug: hello-again\nisPublish: false\npublishDate:\nupdateDate:\n",
    });
    const reopened = await handlers.getArticle(web, { id: copy.id, ref: "draft" });
    expect(reopened).toMatchObject({ revision: copy.revision, body: copy.body });
    expect(await handlers.listVersions(web, { id: copy.id })).toHaveLength(1);
    expect(github.messageAt(github.refs.get(draftRefName(copy.id)) ?? "")).toContain(
      "Duplicate blog/hello.md to blog/hello-again.md",
    );
    expect(await handlers.getArticle(web, { id: SOURCE_ID, ref: "draft" })).toEqual(source);
  });

  it("copies the draft text of an article being edited, not its published text", async () => {
    const { handlers } = setup();
    const main = await handlers.getArticle(web, { id: SOURCE_ID, ref: "draft" });
    const draft = await handlers.updateArticle(web, {
      id: SOURCE_ID,
      revision: main.revision,
      body: "Edited.",
    });

    const copy = await handlers.duplicateArticle(web, {
      id: SOURCE_ID,
      revision: draft.revision,
      slug: "copy",
    });

    expect(copy.body).toBe("Edited.");
  });

  it.each([
    { reason: "a used slug", input: { slug: "hello" }, code: "SLUG_ALREADY_USED" },
    { reason: "an existing file", input: { slug: "legacy" }, code: "ARTICLE_ALREADY_EXISTS" },
    { reason: "a moved revision", input: { revision: "old" }, code: "REVISION_CONFLICT" },
    { reason: "a missing source", input: { id: "blog/gone.md" }, code: "NOT_FOUND" },
  ])("refuses $reason without writing", async ({ input, code }) => {
    const { github, handlers } = setup({ "blog/legacy.md": "---\nslug: other\n---\n" });
    const { revision } = await handlers.getArticle(web, { id: SOURCE_ID, ref: "draft" });

    const refused = handlers.duplicateArticle(web, {
      id: SOURCE_ID,
      revision,
      slug: "copy",
      ...input,
    });

    await expect(refused).rejects.toMatchObject({ code });
    expect(github.createdCommits).toBe(0);
  });

  it.each([
    { id: "about.md", file: "---\ntitle: About\n---\n", code: "INVALID_ARTICLE_ID" },
    { id: "blog/broken.md", file: "---\ntitle: [\n---\n", code: "INVALID_FRONTMATTER" },
  ])("refuses to copy $id ($code)", async ({ id, file, code }) => {
    const { handlers } = setup({ [id]: file });
    const { revision } = await handlers.getArticle(web, { id, ref: "draft" });

    const refused = handlers.duplicateArticle(web, { id, revision, slug: "copy" });

    await expect(refused).rejects.toMatchObject({ code });
  });
});

describe("duplicating an article in the mock store", () => {
  it("adds an unpublished copy whose slug is then taken", async () => {
    const handlers = createMockArticleHandlers();
    const id = "product/sample-project.md";
    const { revision, body } = await handlers.getArticle(web, { id, ref: "draft" });
    const input = { id, revision, slug: "second-project", title: "Second" };

    const copy = await handlers.duplicateArticle(web, input);

    expect(copy).toMatchObject({ title: "Second", status: "draft", body });
    expect(copy.frontmatterRaw).not.toContain("publishedOnce");
    await expect(handlers.duplicateArticle(web, input)).rejects.toMatchObject({
      code: "SLUG_ALREADY_USED",
    });
  });
});
