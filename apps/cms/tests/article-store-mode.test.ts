import type { CmsApiHttpError } from "@cms/api-contract/schemas";
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createArticleStoreHandlers } from "@/server/article-store";
import { draftRefName, historyRefPrefix } from "@/server/github/ref-names";
import { useTestD1 } from "./d1-database";
import { FakeGitHub } from "./fake-github";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };

const ID = "blog/hello.md";
const FILE =
  "---\ntitle: Hello\nslug: hello\ncategory: tech\nisPublish: true\npublishDate: 2026-01-02\npublishedOnce: true\n---\nHello.\n";

const d1 = useTestD1();

async function rejectionOf(promise: Promise<unknown>): Promise<CmsApiHttpError> {
  return (await promise.then(
    () => expect.unreachable("expected a rejection"),
    (error: unknown) => error,
  )) as CmsApiHttpError;
}

function setup() {
  const github = new FakeGitHub({ [ID]: FILE });
  const handlers = createArticleStoreHandlers(github, d1.db, { sleep: async () => {} });

  async function save() {
    const { revision } = await handlers.getArticle(web, { id: ID, ref: "draft" });
    return handlers.updateArticle(web, { id: ID, revision, body: "Edited.\n" });
  }

  async function draftPlaces() {
    const row = await d1.db
      .prepare("SELECT COUNT(*) AS count FROM drafts")
      .first<{ count: number }>();
    return { github: github.refs.has(draftRefName(ID)), d1: row?.count === 1 };
  }

  return { github, handlers, save, draftPlaces };
}

describe("article store chosen by mode", () => {
  it("saves drafts only to GitHub while mode is github", async () => {
    await d1.setMode("github");
    const { save, draftPlaces } = setup();

    await save();

    expect(await draftPlaces()).toEqual({ github: true, d1: false });
  });

  it("saves drafts only to D1 while mode is d1", async () => {
    const { save, draftPlaces } = setup();

    await save();

    expect(await draftPlaces()).toEqual({ github: false, d1: true });
  });

  it("sends nothing to GitHub when mode turns frozen before the draft ref is updated", async () => {
    await d1.setMode("github");
    const { github, save, draftPlaces } = setup();
    const createCommit = github.createCommit.bind(github);
    github.createCommit = async (commit) => {
      await d1.setMode("frozen");
      return createCommit(commit);
    };

    const error = await rejectionOf(save());

    expect(error.code).toBe("UPSTREAM_UNAVAILABLE");
    expect(await draftPlaces()).toEqual({ github: false, d1: false });
  });

  it("closes the D1 draft on publish without creating GitHub draft or history refs", async () => {
    const { github, handlers, save, draftPlaces } = setup();
    const saved = await save();

    const result = await handlers.publishArticle(web, { id: ID, revision: saved.revision });

    expect(result.status).toBe("published");
    expect(await draftPlaces()).toEqual({ github: false, d1: false });
    expect([...github.refs.keys()].filter((name) => name.startsWith(historyRefPrefix(ID)))).toEqual(
      [],
    );
    expect(github.fileAt("refs/heads/main", ID)).toContain("Edited.\n");
  });
});
