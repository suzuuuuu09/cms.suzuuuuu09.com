import { createCmsRpcClient } from "@cms/api-contract/client";
import { CmsApiHttpError } from "@cms/api-contract/schemas";
import { createCmsApiApp } from "@cms/api-contract/server";
import { describe, expect, it } from "vite-plus/test";
import { createLinkTitleFetcher } from "../src/server/link-title";
import { createMockArticleHandlers } from "../src/server/mock/article-store";

interface FakeCall {
  url: string;
  init?: RequestInit;
}

function fakeFetch(handler: (url: string) => Response | Promise<Response>) {
  const calls: FakeCall[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url);
  };
  return { impl: impl as typeof fetch, calls };
}

function htmlResponse(html: string, contentType = "text/html; charset=utf-8"): Response {
  return new Response(html, { status: 200, headers: { "content-type": contentType } });
}

function bytesResponse(prefix: string, middleByte: number, suffix: string): Response {
  const encoder = new TextEncoder();
  const head = encoder.encode(prefix);
  const tail = encoder.encode(suffix);
  const bytes = new Uint8Array(head.length + 1 + tail.length);
  bytes.set(head, 0);
  bytes[head.length] = middleByte;
  bytes.set(tail, head.length + 1);
  return new Response(bytes as unknown as BodyInit, {
    status: 200,
    headers: { "content-type": "text/html" },
  });
}

describe("link title fetching (ADR-076)", () => {
  it("extracts the first title, decodes entities, and collapses whitespace", async () => {
    const { impl, calls } = fakeFetch(() =>
      htmlResponse(
        `<html><head><title>  Hello &amp;\n   World &#8212; &lt;x&gt; &quot;q&quot; &#39;a&#39; &apos;b&apos; &nbsp; end </title><title>Second</title></head></html>`,
      ),
    );
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/page")).resolves.toBe(
      `Hello & World — <x> "q" 'a' 'b' end`,
    );
    expect(calls.map((call) => call.url)).toEqual(["https://example.com/page"]);
  });

  it("decodes the full HTML named entity table", async () => {
    const { impl } = fakeFetch(() => htmlResponse(`<title>&copy; &mdash; &rsquo;</title>`));
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/page")).resolves.toBe("© — ’");
  });

  it("replaces null and surrogate numeric references with U+FFFD", async () => {
    const { impl } = fakeFetch(() => htmlResponse(`<title>A&#0;B&#xD800;C</title>`));
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/page")).resolves.toBe("A\ufffdB\ufffdC");
  });

  it("removes control characters from the title, raw or referenced", async () => {
    const { impl } = fakeFetch(() => htmlResponse(`<title>A\u0001B&#1;C</title>`));
    const fetchTitle = createLinkTitleFetcher(impl);

    const title = await fetchTitle("https://example.com/page");
    expect(title).toBe("ABC");
    expect(title).not.toContain("\u0001");
  });

  it("reads an uppercase title element with attributes", async () => {
    const { impl } = fakeFetch(() =>
      htmlResponse(`<HTML><HEAD><TITLE lang="en">Upper Case</TITLE></HEAD></HTML>`),
    );
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/")).resolves.toBe("Upper Case");
  });

  it("reads an uppercase TITLE element with lang and a spaced closing tag", async () => {
    const { impl } = fakeFetch(() => htmlResponse(`<TITLE lang="ja">日本語のタイトル</TITLE >`));
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/")).resolves.toBe("日本語のタイトル");
  });

  it("skips a <titlex> lookalike and reads the first real title element", async () => {
    const { impl } = fakeFetch(() => htmlResponse(`<titlex>Fake</titlex><title>Real</title>`));
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/")).resolves.toBe("Real");
  });

  it("answers null quickly for a body of unclosed <title> tags", async () => {
    const { impl } = fakeFetch(() => htmlResponse("<title>".repeat(50_000)));
    const fetchTitle = createLinkTitleFetcher(impl);

    const startedAt = performance.now();
    await expect(fetchTitle("https://example.com/")).resolves.toBeNull();
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });

  it("answers quickly when <title> is stuffed with bare '<' characters", async () => {
    const { impl } = fakeFetch(() => htmlResponse(`<title>${"<".repeat(500_000)}</title>`));
    const fetchTitle = createLinkTitleFetcher(impl);

    const startedAt = performance.now();
    await expect(fetchTitle("https://example.com/")).resolves.toBe("<".repeat(4096));
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });

  it("follows a redirect manually, resolving it against the current URL", async () => {
    const { impl, calls } = fakeFetch((url) => {
      if (url === "https://example.com/old") {
        return new Response(null, { status: 302, headers: { location: "/new" } });
      }
      return htmlResponse(`<title>Redirected</title>`);
    });
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/old")).resolves.toBe("Redirected");
    expect(calls.map((call) => call.url)).toEqual([
      "https://example.com/old",
      "https://example.com/new",
    ]);
    for (const call of calls) {
      expect(call.init?.redirect).toBe("manual");
      expect(call.init?.headers).toMatchObject({ accept: "text/html" });
      expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("does not fetch a redirect to localhost or an IP literal", async () => {
    for (const target of ["http://localhost/admin", "http://127.0.0.1/admin"]) {
      const { impl, calls } = fakeFetch(
        () => new Response(null, { status: 302, headers: { location: target } }),
      );
      const fetchTitle = createLinkTitleFetcher(impl);

      await expect(fetchTitle("https://example.com/start")).resolves.toBeNull();
      expect(calls.map((call) => call.url)).toEqual(["https://example.com/start"]);
    }
  });

  it("gives up after five redirects", async () => {
    const { impl, calls } = fakeFetch((url) => {
      const step = Number(new URL(url).pathname.slice(2));
      return new Response(null, { status: 302, headers: { location: `/r${step + 1}` } });
    });
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/r0")).resolves.toBeNull();
    expect(calls).toHaveLength(6);
  });

  it("refuses disallowed URLs without fetching at all", async () => {
    const refused = [
      "ftp://example.com/file",
      "https://user:secret@example.com/page",
      "https://example.com:8443/page",
      "https://127.0.0.1/page",
      "https://[::1]/page",
      "http://intranet/page",
      "http://printer.local/page",
      "http://service.internal/page",
      "http://nas.home.arpa/page",
      "http://localhost/page",
      "http://wiki.localhost/page",
      "http://localhost./page",
      "not a url",
    ];
    for (const url of refused) {
      const { impl, calls } = fakeFetch(() => htmlResponse(`<title>Never</title>`));
      const fetchTitle = createLinkTitleFetcher(impl);

      await expect(fetchTitle(url), url).resolves.toBeNull();
      expect(calls, url).toHaveLength(0);
    }
  });

  it("accepts a URL naming the default port explicitly", async () => {
    const { impl, calls } = fakeFetch(() => htmlResponse(`<title>Default Port</title>`));
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com:443/page")).resolves.toBe("Default Port");
    expect(calls).toHaveLength(1);
  });

  it("returns null for a non-HTML response even when it contains a title element", async () => {
    const { impl } = fakeFetch(() => htmlResponse(`<title>Json</title>`, "application/json"));
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/data")).resolves.toBeNull();
  });

  it("accepts XHTML responses", async () => {
    const { impl } = fakeFetch(() =>
      htmlResponse(`<title>XHTML Page</title>`, "application/xhtml+xml"),
    );
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/page")).resolves.toBe("XHTML Page");
  });

  it("returns null when the title starts after the first 512 KiB", async () => {
    const { impl } = fakeFetch(() =>
      htmlResponse(`<html><head>${"x".repeat(512 * 1024)}<title>Late</title></head></html>`),
    );
    const fetchTitle = createLinkTitleFetcher(impl);

    await expect(fetchTitle("https://example.com/huge")).resolves.toBeNull();
  });

  it("returns null when the response is not successful or the fetch fails", async () => {
    const notFound = fakeFetch(
      () =>
        new Response(`<title>Missing</title>`, {
          status: 404,
          headers: { "content-type": "text/html" },
        }),
    );
    await expect(
      createLinkTitleFetcher(notFound.impl)("https://example.com/missing"),
    ).resolves.toBeNull();

    const failing = fakeFetch(() => {
      throw new Error("network down");
    });
    await expect(
      createLinkTitleFetcher(failing.impl)("https://example.com/page"),
    ).resolves.toBeNull();
  });

  it("returns null when there is no title or it is only whitespace", async () => {
    const missing = fakeFetch(() => htmlResponse(`<html><body>No title</body></html>`));
    await expect(createLinkTitleFetcher(missing.impl)("https://example.com/")).resolves.toBeNull();

    const blank = fakeFetch(() => htmlResponse(`<title>   </title>`));
    await expect(createLinkTitleFetcher(blank.impl)("https://example.com/")).resolves.toBeNull();
  });

  it("decodes a windows-1252 title named by the Content-Type charset", async () => {
    // 0xE9 is "é" in windows-1252 and invalid as UTF-8 alone.
    const { impl } = fakeFetch(() => {
      const encoder = new TextEncoder();
      const head = encoder.encode(`<title>Caf`);
      const tail = encoder.encode(`</title>`);
      const bytes = new Uint8Array(head.length + 1 + tail.length);
      bytes.set(head, 0);
      bytes[head.length] = 0xe9;
      bytes.set(tail, head.length + 1);
      return new Response(bytes as unknown as BodyInit, {
        status: 200,
        headers: { "content-type": "text/html; charset=windows-1252" },
      });
    });

    await expect(createLinkTitleFetcher(impl)("https://example.com/")).resolves.toBe("Café");
  });

  it("decodes a windows-1252 title named by a meta charset", async () => {
    const direct = fakeFetch(() =>
      bytesResponse(
        `<html><head><meta charset="windows-1252"><title>Caf`,
        0xe9,
        `</title></head></html>`,
      ),
    );
    await expect(createLinkTitleFetcher(direct.impl)("https://example.com/")).resolves.toBe("Café");

    const httpEquiv = fakeFetch(() =>
      bytesResponse(
        `<html><head><meta http-equiv="Content-Type" content="text/html; charset=windows-1252"><title>Caf`,
        0xe9,
        `</title></head></html>`,
      ),
    );
    await expect(createLinkTitleFetcher(httpEquiv.impl)("https://example.com/")).resolves.toBe(
      "Café",
    );
  });

  it("falls back to UTF-8 for a charset the runtime does not know", async () => {
    const { impl } = fakeFetch(() =>
      htmlResponse(`<title>Plain ASCII</title>`, "text/html; charset=no-such-encoding"),
    );
    await expect(createLinkTitleFetcher(impl)("https://example.com/")).resolves.toBe("Plain ASCII");
  });
});

function createApiWithLinkTitle(fetchLinkTitle?: (url: string) => Promise<string | null>) {
  return createCmsApiApp({
    hooks: {
      authenticate: async (c, next) => {
        const actor = c.req.header("x-test-actor") === "cli" ? "cli" : "web";
        c.set("principal", { actor, email: "owner@example.com", aud: "test-aud" });
        await next();
      },
      enforceOrigin: async (_c, next) => {
        await next();
      },
      requireActor: (allowed) => async (c, next) => {
        const principal = c.get("principal");
        if (!allowed.includes(principal.actor)) {
          if (principal.actor === "cli") {
            throw new CmsApiHttpError(
              403,
              "FORBIDDEN_FOR_CLI",
              "CLI credentials are not permitted to perform this operation.",
            );
          }
          throw new CmsApiHttpError(403, "FORBIDDEN", "Actor is not permitted for this operation.");
        }
        await next();
      },
    },
    handlers: createMockArticleHandlers(),
    fetchLinkTitle,
  });
}

describe("GET /api/link-title", () => {
  it("answers the injected fetcher's title to the web actor", async () => {
    const seen: string[] = [];
    const app = createApiWithLinkTitle(async (url) => {
      seen.push(url);
      return "Example Page";
    });

    const res = await app.request(
      `http://cms.local/api/link-title?url=${encodeURIComponent("https://example.com/page")}`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { title: "Example Page" } });
    expect(seen).toEqual(["https://example.com/page"]);

    const client = createCmsRpcClient("http://cms.local", {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init)),
    });
    const rpcRes = await client.api["link-title"].$get({
      query: { url: "https://example.com/other" },
    });
    expect(rpcRes.status).toBe(200);
    expect(await rpcRes.json()).toEqual({ data: { title: "Example Page" } });
  });

  it("answers null without a fetcher instead of failing", async () => {
    const app = createApiWithLinkTitle();
    const res = await app.request(
      `http://cms.local/api/link-title?url=${encodeURIComponent("https://example.com/page")}`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { title: null } });
  });

  it("refuses the CLI actor without fetching", async () => {
    const seen: string[] = [];
    const app = createApiWithLinkTitle(async (url) => {
      seen.push(url);
      return "Example Page";
    });

    const res = await app.request(
      `http://cms.local/api/link-title?url=${encodeURIComponent("https://example.com/page")}`,
      { headers: { "x-test-actor": "cli" } },
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "FORBIDDEN_FOR_CLI",
    );
    expect(seen).toEqual([]);
  });

  it("rejects a URL longer than 2048 characters with 400", async () => {
    const seen: string[] = [];
    const app = createApiWithLinkTitle(async (url) => {
      seen.push(url);
      return "Example Page";
    });
    const tooLong = `https://example.com/${"a".repeat(2048)}`;

    const res = await app.request(
      `http://cms.local/api/link-title?url=${encodeURIComponent(tooLong)}`,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
    expect(seen).toEqual([]);
  });
});
