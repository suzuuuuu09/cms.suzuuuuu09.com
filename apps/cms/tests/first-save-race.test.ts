import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { GitHubError } from "@/server/github/gateway";
import { draftRefName } from "@/server/github/ref-names";
import { FakeGitHub } from "./fake-github";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

const ID = "blog/hello.md";
const MAIN_REF = "refs/heads/main";
const FILE = [
  "---",
  "title: Hello",
  "slug: hello",
  "category: tech",
  "isPublish: true",
  "publishDate: 2026-01-02",
  "publishedOnce: true",
  "---",
  "Hello body.",
  "",
].join("\n");

type Handlers = ReturnType<typeof createGitHubArticleHandlers>;

/** Runs `between` after the first updateRefs, whose answer is then lost. */
class LosesFirstAnswer extends FakeGitHub {
  between: (() => Promise<void>) | null = null;

  override async updateRefs(updates: Parameters<FakeGitHub["updateRefs"]>[0]) {
    const between = this.between;
    this.between = null;
    await super.updateRefs(updates);

    if (between) {
      await between();
      throw new GitHubError("unavailable", "connection reset");
    }
  }
}

/** Runs `between` just before the first draft is written, as another device would. */
class MovesBeforeFirstUpdate extends FakeGitHub {
  between: (() => Promise<void>) | null = null;
  /** Every text a draft of `ID` held after `between`, even for a moment. */
  readonly draftsSeen: Array<string | undefined> = [];

  override async updateRefs(updates: Parameters<FakeGitHub["updateRefs"]>[0]) {
    const between = this.between;
    this.between = null;
    if (between) {
      await between();
      this.draftsSeen.length = 0;
    }
    await super.updateRefs(updates);
    if (this.refs.has(draftRefName(ID))) {
      this.draftsSeen.push(this.fileAt(draftRefName(ID), ID));
    }
  }
}

async function saveAndPublish(handlers: Handlers, id: string, body: string) {
  const opened = await handlers.getArticle(web, { id, ref: "draft" });
  const saved = await handlers.updateArticle(web, { id, revision: opened.revision, body });
  await handlers.publishArticle(web, { id, revision: saved.revision });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => "ok",
    (error: CmsApiHttpError) => error.code,
  );
}

describe("a first save racing another device (ADR-101, ADR-117)", () => {
  it("conflicts and leaves no draft when the article was published meanwhile", async () => {
    const github = new MovesBeforeFirstUpdate({ [ID]: FILE });
    const handlers = createGitHubArticleHandlers(github);
    const opened = await handlers.getArticle(web, { id: ID, ref: "draft" });
    github.between = () => saveAndPublish(handlers, ID, "Theirs.\n");

    const code = await codeOf(
      handlers.updateArticle(web, { id: ID, revision: opened.revision, body: "Mine.\n" }),
    );

    expect(code).toBe("REVISION_CONFLICT");
    // Not even for a moment: another device could open such a draft and publish it.
    expect(github.draftsSeen).toEqual([]);
    expect(github.refs.has(draftRefName(ID))).toBe(false);
    expect(github.fileAt(MAIN_REF, ID)).toContain("Theirs.\n");
  });

  it("conflicts when the same new article was created and published meanwhile", async () => {
    const github = new MovesBeforeFirstUpdate({ [ID]: FILE });
    const handlers = createGitHubArticleHandlers(github);
    const id = "blog/fresh.md";
    github.between = async () => {
      const created = await handlers.createArticle(web, { type: "blog", slug: "fresh" });
      const ready = await handlers.updateArticle(web, {
        id,
        revision: created.revision,
        frontmatterRaw: FILE.split("---\n")[1]?.replace("slug: hello", "slug: fresh"),
      });
      await handlers.publishArticle(web, { id, revision: ready.revision });
    };

    const code = await codeOf(handlers.createArticle(web, { type: "blog", slug: "fresh" }));

    expect(code).toBe("REVISION_CONFLICT");
    expect(github.refs.has(draftRefName(id))).toBe(false);
  });

  it("saves on top of the new main when only another article moved it", async () => {
    const otherId = "blog/other.md";
    const github = new MovesBeforeFirstUpdate({
      [ID]: FILE,
      [otherId]: FILE.replace("slug: hello", "slug: other"),
    });
    const handlers = createGitHubArticleHandlers(github, { sleep: async () => {} });
    const opened = await handlers.getArticle(web, { id: ID, ref: "draft" });
    github.between = () => saveAndPublish(handlers, otherId, "Other.\n");

    const saved = await handlers.updateArticle(web, {
      id: ID,
      revision: opened.revision,
      body: "Mine.\n",
    });

    expect(saved.revision).toBe(`v1:d:${github.refs.get(draftRefName(ID))}`);
    expect(github.fileAt(draftRefName(ID), ID)).toContain("Mine.\n");
    expect(github.fileAt(draftRefName(ID), otherId)).toContain("Other.\n");
  });

  it("gives up with 503 and no draft when main moves before every attempt", async () => {
    const otherId = "blog/other.md";
    const github = new FakeGitHub({
      [ID]: FILE,
      [otherId]: FILE.replace("slug: hello", "slug: other"),
    });
    const other = createGitHubArticleHandlers(github);
    const updateRefs = github.updateRefs.bind(github);
    let saves = 0;
    let otherIsSaving = false;
    github.updateRefs = async (updates) => {
      if (!otherIsSaving) {
        otherIsSaving = true;
        saves += 1;
        await saveAndPublish(other, otherId, `Other ${saves}.\n`);
        otherIsSaving = false;
      }
      await updateRefs(updates);
    };
    const handlers = createGitHubArticleHandlers(github, { sleep: async () => {} });
    const opened = await handlers.getArticle(web, { id: ID, ref: "draft" });

    const code = await codeOf(
      handlers.updateArticle(web, { id: ID, revision: opened.revision, body: "Mine.\n" }),
    );

    expect(code).toBe("UPSTREAM_UNAVAILABLE");
    expect(saves).toBe(3);
    expect(github.refs.has(draftRefName(ID))).toBe(false);
  });

  it("saves when the answer was lost and main moved since", async () => {
    const otherId = "blog/other.md";
    const github = new LosesFirstAnswer({
      [ID]: FILE,
      [otherId]: FILE.replace("slug: hello", "slug: other"),
    });
    const handlers = createGitHubArticleHandlers(github, { sleep: async () => {} });
    const opened = await handlers.getArticle(web, { id: ID, ref: "draft" });
    github.between = () => saveAndPublish(handlers, otherId, "Other.\n");

    const saved = await handlers.updateArticle(web, {
      id: ID,
      revision: opened.revision,
      body: "Mine.\n",
    });

    expect(saved.revision).toBe(`v1:d:${github.refs.get(draftRefName(ID))}`);
  });

  it("keeps the draft closable when a lost save was discarded before its retry", async () => {
    const github = new LosesFirstAnswer({ [ID]: FILE });
    const handlers = createGitHubArticleHandlers(github, { sleep: async () => {} });
    const opened = await handlers.getArticle(web, { id: ID, ref: "draft" });
    github.between = async () => {
      const draft = await handlers.getArticle(web, { id: ID, ref: "draft" });
      await handlers.discardDraft(web, { id: ID, revision: draft.revision });
    };

    const saved = await handlers.updateArticle(web, {
      id: ID,
      revision: opened.revision,
      body: "Mine.\n",
    });

    expect(await codeOf(handlers.discardDraft(web, { id: ID, revision: saved.revision }))).toBe(
      "ok",
    );
  });
});
