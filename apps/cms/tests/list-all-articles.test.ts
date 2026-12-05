import { createCmsRpcClient } from "@cms/api-contract/client";
import { describe, expect, it } from "vite-plus/test";
import { listAllArticles } from "@/lib/list-all-articles";

function summary(id: string) {
  return {
    id,
    type: "blog",
    slug: id,
    title: id,
    tags: [],
    status: "draft",
    hasDraft: true,
    revision: "rev",
    updatedAt: "2026-12-06T00:00:00.000Z",
    updatedBy: "web",
  };
}

// Serves the articles 2 per page so a single request cannot return them all.
function pagedFetch(ids: string[]): typeof fetch {
  return async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const offset = Number(url.searchParams.get("cursor") ?? 0);
    const next = offset + 2;
    return Response.json({
      data: ids.slice(offset, next).map(summary),
      meta: { total: ids.length, nextCursor: next < ids.length ? String(next) : null },
    });
  };
}

describe("listAllArticles", () => {
  it("returns articles from every page in order", async () => {
    const ids = ["blog/1.md", "blog/2.md", "blog/3.md", "blog/4.md", "blog/5.md"];
    const client = createCmsRpcClient("http://cms.test", { fetch: pagedFetch(ids) });

    const articles = await listAllArticles(client);

    expect(articles.map((article) => article.id)).toEqual(ids);
  });
});
