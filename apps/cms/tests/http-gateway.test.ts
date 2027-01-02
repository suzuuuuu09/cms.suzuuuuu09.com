import { generateKeyPairSync } from "node:crypto";
import { decodeJwt } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { GitHubGateway } from "@/server/github/gateway";
import { createHttpGitHubGateway, loadGitHubAppConfigFromEnv } from "@/server/github/http-gateway";

const NOW = new Date("2026-12-10T00:00:00.000Z");
const REPO = "https://api.github.com/repos/owner/repo";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

interface SentRequest {
  method: string;
  url: string;
  authorization: string | null;
  accept: string | null;
  body: any;
  at: number;
}

type Answer = (request: SentRequest) => Response | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function json(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), init);
}

function connectAsApp(answer: Answer) {
  const requests: SentRequest[] = [];
  let issued = 0;
  const gateway = createHttpGitHubGateway(
    { appId: "app-1", privateKey, owner: "owner", repo: "repo" },
    async (input, init) => {
      const request: SentRequest = {
        method: init?.method ?? "GET",
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        accept: new Headers(init?.headers).get("accept"),
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        at: Date.now(),
      };
      requests.push(request);

      const answered = answer(request);
      if (answered) {
        return answered;
      }
      if (request.url === `${REPO}/installation`) {
        return json({ id: 42 });
      }
      if (request.url === "https://api.github.com/app/installations/42/access_tokens") {
        issued += 1;
        return json({
          token: `token-${issued}`,
          expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        });
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    },
  );

  return { gateway, requests };
}

const mainRef = () => json({ ref: "refs/heads/main", object: { sha: "main-1" } });

describe("GitHub failures", () => {
  const readMain = (gateway: GitHubGateway) => gateway.readRef("refs/heads/main");
  const failing = (status: number, headers: Record<string, string> = {}) =>
    connectAsApp(({ url }) =>
      url.includes("/git/ref/") ? new Response("private text", { status, headers }) : undefined,
    ).gateway;

  const nowSeconds = NOW.getTime() / 1000;
  const temporary: Array<[name: string, gateway: () => GitHubGateway, wait: number | undefined]> = [
    ["a 500", () => failing(500), undefined],
    ["a 503", () => failing(503), undefined],
    ["a 429 with Retry-After", () => failing(429, { "retry-after": "30" }), 30],
    [
      "a 403 for a used-up rate limit",
      () =>
        failing(403, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(nowSeconds + 90),
        }),
      90,
    ],
    [
      "a rate limit whose reset has just passed",
      () =>
        failing(403, {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(nowSeconds - 5),
        }),
      1,
    ],
    ["a 403 with Retry-After", () => failing(403, { "retry-after": "60" }), 60],
  ];

  for (const [name, gateway, retryAfterSeconds] of temporary) {
    it(`asks to retry later after ${name}`, async () => {
      await expect(readMain(gateway())).rejects.toMatchObject({
        kind: "unavailable",
        retryAfterSeconds,
      });
    });
  }

  it("asks to retry later when the connection fails", async () => {
    const { gateway } = connectAsApp(({ url }) => {
      if (url.includes("/git/ref/")) {
        throw new Error("connection reset");
      }
      return undefined;
    });

    await expect(readMain(gateway)).rejects.toMatchObject({ kind: "unavailable" });
  });

  for (const [status, headers] of [
    [401, {}],
    [403, { "x-ratelimit-remaining": "12" }],
    [422, { "x-ratelimit-remaining": "0" }],
  ] as const) {
    it(`does not ask to retry after ${status}, and keeps GitHub's answer out of the message`, async () => {
      const error = await readMain(failing(status, headers)).catch((reason: unknown) => reason);

      expect(error).toMatchObject({ kind: "misconfigured" });
      expect(String(error)).toContain(String(status));
      expect(String(error)).not.toContain("private text");
    });
  }

  const readRuns = (gateway: GitHubGateway) => gateway.listRunsForCommit("commit");
  const operations: Array<
    [name: string, path: string, status: number, operate: (gateway: GitHubGateway) => unknown]
  > = [
    ["installation", "/installation", 401, readMain],
    ["installation token", "/access_tokens", 401, readMain],
    ["installation for the runs", "/installation", 401, readRuns],
    ["Actions token", "/access_tokens", 401, readRuns],
    ["runs", "/actions/runs", 500, readRuns],
    ["ref list", "/matching-refs/", 500, (gateway) => gateway.listRefs("refs/history/")],
    ["commit list", "/commits", 500, (gateway) => gateway.listCommits("head", 1)],
    ["GraphQL", "/graphql", 500, (gateway) => gateway.readSyncState()],
  ];

  for (const [name, path, status, operate] of operations) {
    it(`reports a failed ${name} request instead of reading its body as an answer`, async () => {
      const { gateway } = connectAsApp(({ url }) =>
        url.replace("/installations/", "/").includes(path) ? json({}, { status }) : undefined,
      );

      await expect(operate(gateway)).rejects.toMatchObject({
        kind: status === 500 ? "unavailable" : "misconfigured",
      });
    });
  }

  it("answers null for the runs when GitHub forbids the Actions token", async () => {
    const { gateway } = connectAsApp(({ url }) =>
      url.includes("/access_tokens") ? json({}, { status: 403 }) : undefined,
    );

    expect(await readRuns(gateway)).toBeNull();
  });

  it("reports an unreadable private key as a setup problem", async () => {
    const gateway = createHttpGitHubGateway(
      { appId: "app-1", privateKey: "not a key", owner: "owner", repo: "repo" },
      async () => expect.unreachable("nothing can be sent without a key"),
    );

    await expect(readMain(gateway)).rejects.toMatchObject({ kind: "misconfigured" });
  });

  it("treats a blank environment variable as missing and names it", () => {
    const load = () =>
      loadGitHubAppConfigFromEnv({
        GITHUB_APP_ID: "1",
        GITHUB_APP_PRIVATE_KEY: "key",
        GITHUB_CONTENT_OWNER: "owner",
        GITHUB_CONTENT_REPO: "  ",
      });

    expect(load).toThrow("GITHUB_CONTENT_REPO");
  });

  it("refuses to fall back to the mock store in production", () => {
    vi.stubEnv("DEV", false);

    expect(() => loadGitHubAppConfigFromEnv({})).toThrow(
      expect.objectContaining({ status: 500, code: "UPSTREAM_MISCONFIGURED" }),
    );
  });
});

describe("signing in as the GitHub App", () => {
  it("signs a token GitHub accepts: backdated, and living under ten minutes", async () => {
    const { gateway, requests } = connectAsApp(({ url }) =>
      url.includes("/actions/runs") ? json({ workflow_runs: [] }) : mainRefOnly({ url }),
    );
    await gateway.readRef("refs/heads/main");
    await gateway.listRunsForCommit("commit");

    const signIns = requests.filter(({ url }) => /installation$|access_tokens$/.test(url));
    expect(signIns.map(({ method }) => method)).toEqual(["GET", "POST", "GET", "POST"]);
    for (const { authorization } of signIns) {
      const claims = decodeJwt(authorization?.replace(/^Bearer /, "") ?? "");
      const now = NOW.getTime() / 1000;
      expect(claims).toEqual({ iss: "app-1", iat: now - 60, exp: now + 540 });
    }
  });

  it("reuses the installation token until five minutes before it expires", async () => {
    const { gateway, requests } = connectAsApp(mainRefOnly);
    const usedToken = async () => {
      await gateway.readRef("refs/heads/main");
      return requests.at(-1)?.authorization;
    };

    expect(await usedToken()).toBe("Bearer token-1");
    vi.setSystemTime(NOW.getTime() + 55 * 60 * 1000 - 1000);
    expect(await usedToken()).toBe("Bearer token-1");
    vi.setSystemTime(NOW.getTime() + 55 * 60 * 1000);
    expect(await usedToken()).toBe("Bearer token-2");
  });

  function mainRefOnly({ url }: Pick<SentRequest, "url">) {
    return url.includes("/git/ref/") ? mainRef() : undefined;
  }
});

describe("reading a file of any size", () => {
  const readNote = (answer: () => Response) => {
    const { gateway, requests } = connectAsApp(({ url }) =>
      url.includes("/contents/") ? answer() : undefined,
    );
    return { requests, read: () => gateway.readTextFile("commit-1", "versions/日本 語.md") };
  };

  it("returns the raw text of the path at that commit", async () => {
    const { read, requests } = readNote(() => new Response("\ufeffline\r\n末尾"));

    expect(await read()).toBe("\ufeffline\r\n末尾");
    expect(requests.at(-1)?.url).toBe(
      `${REPO}/contents/versions/${encodeURIComponent("日本 語.md")}?ref=commit-1`,
    );
    expect(requests.at(-1)?.accept).toBe("application/vnd.github.raw+json");
  });

  it("returns null only when the path is absent", async () => {
    expect(await readNote(() => new Response(null, { status: 404 })).read()).toBeNull();
    await expect(readNote(() => new Response(null, { status: 503 })).read()).rejects.toMatchObject({
      kind: "unavailable",
    });
  });
});

describe("reading refs", () => {
  it("returns only the exact ref, never one that merely starts with the name", async () => {
    const answers = [
      mainRef(),
      json({ ref: "refs/heads/main-old", object: { sha: "old" } }),
      json([{ ref: "refs/heads/main", object: { sha: "listed" } }]),
      new Response(null, { status: 404 }),
    ];
    const { gateway } = connectAsApp(({ url }) =>
      url.includes("/git/ref/") ? answers.shift() : undefined,
    );

    expect(await gateway.readRef("refs/heads/main")).toBe("main-1");
    expect(await gateway.readRef("refs/heads/main")).toBeNull();
    expect(await gateway.readRef("refs/heads/main")).toBeNull();
    expect(await gateway.readRef("refs/heads/main")).toBeNull();
  });

  it("keeps the slashes of a ref name and escapes the rest", async () => {
    const { gateway, requests } = connectAsApp(({ url }) =>
      url.includes("/git/ref/") ? new Response(null, { status: 404 }) : undefined,
    );

    await gateway.readRef("refs/heads/draft/blog/日本 refs/a.md");

    expect(requests.at(-1)?.url).toBe(
      `${REPO}/git/ref/heads/draft/blog/${encodeURIComponent("日本 refs")}/a.md`,
    );
  });

  it("collects every page of a ref list", async () => {
    const next = `${REPO}/git/matching-refs/history/?page=2`;
    const { gateway } = connectAsApp(({ url }) => {
      if (url === next) {
        return json([{ ref: "refs/history/b", object: { sha: "b" } }], {
          headers: { link: `<${REPO}/first>; rel="first"` },
        });
      }
      if (url === `${REPO}/git/matching-refs/history/`) {
        return json([{ ref: "refs/history/a", object: { sha: "a" } }], {
          headers: { link: `<${next}>;  rel="next", <${REPO}/last>; rel="last"` },
        });
      }
      return undefined;
    });

    expect(await gateway.listRefs("refs/history/")).toEqual([
      { name: "refs/history/a", oid: "a" },
      { name: "refs/history/b", oid: "b" },
    ]);
  });
});

describe("reading articles", () => {
  const blob = (text: string) => ({ oid: `blob-${text}`, text, isTruncated: false });

  function connectMain(repository: Record<string, unknown>) {
    return connectAsApp(({ url, body }) => {
      if (!url.endsWith("/graphql")) {
        return undefined;
      }
      return body.query.includes("committedDate")
        ? json({
            data: {
              repository: { ref: { target: { oid: "main-1", committedDate: "2026-12-01" } } },
            },
          })
        : json({ data: { repository } });
    });
  }

  it("returns the Markdown files of both folders and the fixed pages, all from one commit", async () => {
    const { gateway, requests } = connectMain({
      blog: {
        entries: [
          { path: "blog/a.md", object: blob("a") },
          { path: "blog/image.webp", object: { oid: "image", text: null, isTruncated: false } },
          { path: "blog/folder.md", object: {} },
        ],
      },
      product: { entries: [{ path: "product/b.md", object: blob("b") }] },
      page0: blob("about"),
      page1: null,
      page2: blob("privacy"),
    });

    expect(await gateway.readMainArticles()).toEqual({
      commitOid: "main-1",
      committedDate: "2026-12-01",
      files: [
        { path: "blog/a.md", blobOid: "blob-a", text: "a" },
        { path: "product/b.md", blobOid: "blob-b", text: "b" },
        { path: "about.md", blobOid: "blob-about", text: "about" },
        { path: "privacy-policy.md", blobOid: "blob-privacy", text: "privacy" },
      ],
    });
    const { query } = requests.at(-1)?.body ?? {};
    for (const path of ["blog", "product", "about.md", "profile.md", "privacy-policy.md"]) {
      expect(query).toContain(`object(expression: "main-1:${path}")`);
    }
    expect(query).toContain("isTruncated");
  });

  for (const [name, unreadable] of [
    ["cut short", { oid: "blob", text: "beginning", isTruncated: true }],
    ["binary", { oid: "blob", text: null, isTruncated: false }],
  ] as const) {
    it(`refuses an article that arrived ${name}, which a save would corrupt`, async () => {
      const { gateway } = connectMain({
        blog: { entries: [{ path: "blog/a.md", object: unreadable }] },
      });

      await expect(gateway.readMainArticles()).rejects.toThrow("blog/a.md");
    });
  }

  it("reports a repository without a main branch as a setup problem", async () => {
    const { gateway } = connectAsApp(({ url }) =>
      url.endsWith("/graphql") ? json({ data: { repository: { ref: null } } }) : undefined,
    );

    await expect(gateway.readMainArticles()).rejects.toMatchObject({ kind: "misconfigured" });
  });

  it("answers file requests in order, with null for a path the commit does not have", async () => {
    const commit = { committedDate: "2026-12-01", message: "Save" };
    const { gateway, requests } = connectAsApp(({ url }) =>
      url.endsWith("/graphql")
        ? json({
            data: {
              repository: {
                f0: { ...commit, oid: "c1", file: { object: blob("a") } },
                f1: { ...commit, oid: "c2", file: null },
              },
            },
            errors: [{ type: "NOT_FOUND", message: "no such path" }],
          })
        : undefined,
    );

    const files = await gateway.readFiles([
      { commitOid: "c1", path: "blog/a.md" },
      { commitOid: "c2", path: "blog/gone.md" },
    ]);

    expect(files).toEqual([
      {
        ...commit,
        commitOid: "c1",
        file: { path: "blog/a.md", blobOid: "blob-a", text: "a" },
      },
      { ...commit, commitOid: "c2", file: null },
    ]);
    const { query, variables } = requests.at(-1)?.body ?? {};
    for (const part of [
      "$o0: GitObjectID!, $p0: String!, $o1: GitObjectID!, $p1: String!",
      "f0: object(oid: $o0)",
      "file(path: $p0)",
      "f1: object(oid: $o1)",
      "file(path: $p1)",
      "isTruncated",
    ]) {
      expect(query).toContain(part);
    }
    expect(variables).toEqual({
      owner: "owner",
      name: "repo",
      o0: "c1",
      p0: "blog/a.md",
      o1: "c2",
      p1: "blog/gone.md",
    });
  });

  it("asks GitHub nothing when no file is requested", async () => {
    const { gateway, requests } = connectAsApp(() => undefined);

    expect(await gateway.readFiles([])).toEqual([]);
    expect(requests).toEqual([]);
  });

  const failures: Array<[name: string, answer: object, kind: string]> = [
    [
      "a commit that cannot be read",
      { data: { repository: { f0: null } }, errors: [{ type: "NOT_FOUND" }] },
      "unavailable",
    ],
    [
      "a rate limit among other errors",
      { data: { repository: {} }, errors: [{ type: "FORBIDDEN" }, { type: "RATE_LIMITED" }] },
      "unavailable",
    ],
    [
      "a refusal next to a missing path",
      { data: { repository: {} }, errors: [{ type: "NOT_FOUND" }, { type: "FORBIDDEN" }] },
      "misconfigured",
    ],
    ["an answer without data", {}, "misconfigured"],
  ];

  for (const [name, answer, kind] of failures) {
    it(`fails on ${name} instead of calling the file missing`, async () => {
      const { gateway } = connectAsApp(({ url }) =>
        url.endsWith("/graphql") ? json(answer) : undefined,
      );

      const reading = gateway.readFiles([{ commitOid: "c1", path: "blog/a.md" }]);

      await expect(reading).rejects.toMatchObject({ kind });
    });
  }

  it("does not take NOT_FOUND for an empty result where nothing may be missing", async () => {
    const { gateway } = connectAsApp(({ url }) =>
      url.endsWith("/graphql")
        ? json({
            data: { repository: { main: { target: { oid: "main-1" } }, drafts: emptyDrafts } },
            errors: [{ type: "NOT_FOUND", message: "drafts" }],
          })
        : undefined,
    );

    await expect(gateway.readSyncState()).rejects.toMatchObject({ kind: "misconfigured" });
  });

  const emptyDrafts = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };

  it("stops after the last page of drafts even though GitHub still sends a cursor", async () => {
    let pages = 0;
    const { gateway } = connectAsApp(({ url }) => {
      if (!url.endsWith("/graphql")) {
        return undefined;
      }
      pages += 1;
      if (pages > 1) {
        throw new Error("read past the last page");
      }
      const drafts = { pageInfo: { hasNextPage: false, endCursor: "last" }, nodes: [null] };
      return json({ data: { repository: { main: { target: { oid: "main-1" } }, drafts } } });
    });

    expect(await gateway.readSyncState()).toEqual({ mainOid: "main-1", draftRefs: [] });
  });

  it("lists commits with their parents, also one without a committer", async () => {
    const { gateway, requests } = connectAsApp(({ url }) =>
      url.includes("/commits?")
        ? json([
            {
              sha: "c2",
              parents: [{ sha: "c1" }],
              commit: { message: "Second", committer: { date: "2026-12-02" } },
            },
            { sha: "c1", parents: [], commit: { message: "First", committer: null } },
          ])
        : undefined,
    );

    expect(await gateway.listCommits("c2", 3)).toEqual([
      { oid: "c2", parentOids: ["c1"], committedDate: "2026-12-02", message: "Second" },
      { oid: "c1", parentOids: [], committedDate: "", message: "First" },
    ]);
    expect(requests.at(-1)).toMatchObject({
      method: "GET",
      url: `${REPO}/commits?sha=c2&per_page=100&page=3`,
    });
  });
});

describe("writing commits and refs", () => {
  function connectWrites() {
    return connectAsApp(({ method, url, body }) => {
      if (url === `${REPO}/git/commits/parent` && method === "GET") {
        return json({ tree: { sha: "parent-tree" } });
      }
      if (url === `${REPO}/git/trees`) {
        return json({ sha: "new-tree" }, { status: 201 });
      }
      if (url === `${REPO}/git/commits`) {
        return json({ sha: "new-commit" }, { status: 201 });
      }
      if (url.endsWith("/graphql")) {
        return body.query.includes("updateRefs")
          ? json({ data: { updateRefs: {} } })
          : json({ data: { repository: { id: "repo-id" } } });
      }
      return undefined;
    });
  }

  async function advanceClockUntilSettled<T>(writing: Promise<T>): Promise<T> {
    let settled = false;
    const done = () => {
      settled = true;
    };
    writing.then(done, done);

    while (!settled) {
      await vi.advanceTimersByTimeAsync(100);
    }
    return writing;
  }

  it("changes only the given files on top of the parent, and deletes the ones without text", async () => {
    const { gateway, requests } = connectWrites();

    const oid = await advanceClockUntilSettled(
      gateway.createCommit({
        parentOid: "parent",
        message: "Save",
        files: [
          { path: "blog/a.md", text: "" },
          { path: "blog/b.md", text: null },
        ],
      }),
    );

    expect(oid).toBe("new-commit");
    const posted = requests.filter(({ method, url }) => method === "POST" && url.includes("/git/"));
    expect(posted.map(({ body }) => body)).toEqual([
      {
        base_tree: "parent-tree",
        tree: [
          { path: "blog/a.md", mode: "100644", type: "blob", content: "" },
          { path: "blog/b.md", mode: "100644", type: "blob", sha: null },
        ],
      },
      { message: "Save", tree: "new-tree", parents: ["parent"] },
    ]);
  });

  it("keeps the parent's tree when the commit changes no file", async () => {
    const { gateway, requests } = connectWrites();

    await advanceClockUntilSettled(
      gateway.createCommit({ parentOid: "parent", message: "Empty", files: [] }),
    );

    expect(requests.some(({ url }) => url.endsWith("/git/trees"))).toBe(false);
    expect(requests.at(-1)?.body).toEqual({
      message: "Empty",
      tree: "parent-tree",
      parents: ["parent"],
    });
  });

  it("sends every ref update in one conditional mutation", async () => {
    const { gateway, requests } = connectWrites();
    const updates = [
      { name: "refs/heads/draft/blog/a.md", beforeOid: "old", afterOid: "new" },
      { name: "refs/history/blog/a.md", beforeOid: "0", afterOid: "new" },
    ];

    await advanceClockUntilSettled(gateway.updateRefs(updates));

    expect(requests.at(-1)?.method).toBe("POST");
    const mutation = requests.at(-1)?.body;
    expect(mutation.query).toContain("updateRefs(");
    expect(mutation.variables).toEqual({ repositoryId: "repo-id", refUpdates: updates });
  });

  it("reports refs GitHub refused to move, although it answers 200", async () => {
    const { gateway } = connectAsApp(({ url, body }) => {
      if (!url.endsWith("/graphql")) {
        return undefined;
      }
      return body.query.includes("updateRefs")
        ? json({ data: { updateRefs: null }, errors: [{ message: "stale" }] })
        : json({ data: { repository: { id: "repo-id" } } });
    });

    const updating = gateway.updateRefs([{ name: "refs/heads/a", beforeOid: "1", afterOid: "2" }]);

    await expect(updating).rejects.toMatchObject({ kind: "rejected" });
  });

  it("leaves over a second between writes, also after one that failed", async () => {
    let commits = 0;
    const { gateway, requests } = connectAsApp(({ method, url }) => {
      if (url !== `${REPO}/git/commits` || method !== "POST") {
        return undefined;
      }
      commits += 1;
      return commits === 1 ? json({}, { status: 500 }) : json({ sha: `commit-${commits}` });
    });
    const commit = () => gateway.createCommit({ parentOid: null, message: "Save", files: [] });

    const results = await advanceClockUntilSettled(
      Promise.allSettled([commit(), commit(), commit()]),
    );

    expect(results.map(({ status }) => status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    const [first = 0, second = 0, third = 0] = requests
      .filter(({ url }) => url.endsWith("/git/commits"))
      .map(({ at }) => at);
    expect(second - first).toBeGreaterThan(1000);
    expect(third - second).toBeGreaterThan(1000);
  });

  it("calls updateRefs beforeSend after waiting for the write queue, and skips GraphQL when it throws", async () => {
    const order: string[] = [];
    let commitSentAt = 0;
    let checkedAt = 0;
    const { gateway, requests } = connectAsApp(({ method, url, body }) => {
      if (url === `${REPO}/git/commits` && method === "POST") {
        commitSentAt = Date.now();
        order.push("commit-sent");
        return json({ sha: "commit-1" });
      }
      if (url.endsWith("/graphql")) {
        if (body.query.includes("updateRefs")) {
          order.push("updateRefs-sent");
          return json({ data: { updateRefs: {} } });
        }
        return json({ data: { repository: { id: "repo-id" } } });
      }
      return undefined;
    });

    const first = gateway.createCommit({ parentOid: null, message: "First", files: [] });
    const second = gateway.updateRefs(
      [{ name: "refs/heads/main", beforeOid: "old", afterOid: "new" }],
      async () => {
        order.push("beforeSend");
        checkedAt = Date.now();
        throw new Error("mode changed");
      },
    );

    const results = await advanceClockUntilSettled(Promise.allSettled([first, second]));

    expect(results[0]?.status).toBe("fulfilled");
    expect(results[1]).toMatchObject({ status: "rejected", reason: new Error("mode changed") });
    expect(order).toEqual(["commit-sent", "beforeSend"]);
    expect(checkedAt - commitSentAt).toBeGreaterThan(1000);
    expect(requests.some(({ body }) => body?.query?.includes("updateRefs"))).toBe(false);
  });
});

describe("comparing commits", () => {
  it.each([
    ["ahead", true],
    ["identical", true],
    ["behind", false],
    ["diverged", false],
  ] as const)(
    "maps compare status %s to %s and requests commit...head",
    async (status, expected) => {
      const { gateway, requests } = connectAsApp(({ url }) =>
        url.includes("/compare/") ? json({ status }) : undefined,
      );

      expect(await gateway.containsCommit("head-oid", "commit-oid")).toBe(expected);
      expect(requests.at(-1)).toMatchObject({
        method: "GET",
        url: `${REPO}/compare/commit-oid...head-oid?per_page=1`,
      });
    },
  );

  it("reports an unknown compare status as unavailable", async () => {
    const { gateway } = connectAsApp(({ url }) =>
      url.includes("/compare/") ? json({ status: "mystery" }) : undefined,
    );

    await expect(gateway.containsCommit("head-oid", "commit-oid")).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("propagates 404 from compare as a rest error", async () => {
    const { gateway } = connectAsApp(({ url }) =>
      url.includes("/compare/") ? new Response("not found", { status: 404 }) : undefined,
    );

    await expect(gateway.containsCommit("head-oid", "missing-oid")).rejects.toMatchObject({
      kind: "misconfigured",
    });
  });
});

describe("token config and commit date", () => {
  it("uses the static token for all requests including actions runs without calling installation", async () => {
    const requests: SentRequest[] = [];
    const gateway = createHttpGitHubGateway(
      { owner: "owner", repo: "repo", token: "static-pat" },
      async (input, init) => {
        const request: SentRequest = {
          method: init?.method ?? "GET",
          url: String(input),
          authorization: new Headers(init?.headers).get("authorization"),
          accept: new Headers(init?.headers).get("accept"),
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
          at: Date.now(),
        };
        requests.push(request);
        if (request.url.includes("/git/ref/")) {
          return mainRef();
        }
        if (request.url.includes("/actions/runs")) {
          return json({ workflow_runs: [] });
        }
        throw new Error(`Unexpected request: ${request.method} ${request.url}`);
      },
    );

    expect(await gateway.readRef("refs/heads/main")).toBe("main-1");
    expect(await gateway.listRunsForCommit("commit-1")).toEqual([]);
    expect(requests.some(({ url }) => url.includes("/installation"))).toBe(false);
    expect(requests.some(({ url }) => url.includes("/access_tokens"))).toBe(false);
    expect(requests.map(({ authorization }) => authorization)).toEqual([
      "Bearer static-pat",
      "Bearer static-pat",
    ]);
  });

  it("includes author and committer only when date is specified on createCommit", async () => {
    const requests: SentRequest[] = [];
    const gateway = createHttpGitHubGateway(
      { owner: "owner", repo: "repo", token: "static-pat" },
      async (input, init) => {
        const request: SentRequest = {
          method: init?.method ?? "GET",
          url: String(input),
          authorization: new Headers(init?.headers).get("authorization"),
          accept: new Headers(init?.headers).get("accept"),
          body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
          at: Date.now(),
        };
        requests.push(request);
        if (request.url === `${REPO}/git/commits`) {
          return json({ sha: "new-commit" }, { status: 201 });
        }
        throw new Error(`Unexpected request: ${request.method} ${request.url}`);
      },
    );

    const runCommit = async (date?: string) => {
      let settled = false;
      const writing = gateway.createCommit({
        parentOid: null,
        message: "Migrate",
        files: [],
        ...(date !== undefined ? { date } : {}),
      });
      writing.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      while (!settled) {
        await vi.advanceTimersByTimeAsync(100);
      }
      return writing;
    };

    await runCommit();
    await runCommit("2027-01-02T03:04:05Z");

    expect(requests[0]?.body).toEqual({
      message: "Migrate",
      parents: [],
    });
    expect(Object.keys(requests[0]?.body)).not.toContain("author");
    expect(Object.keys(requests[0]?.body)).not.toContain("committer");

    expect(requests[1]?.body).toEqual({
      message: "Migrate",
      parents: [],
      author: {
        name: "cms-migration",
        email: "cms-migration@example.com",
        date: "2027-01-02T03:04:05Z",
      },
      committer: {
        name: "cms-migration",
        email: "cms-migration@example.com",
        date: "2027-01-02T03:04:05Z",
      },
    });
  });
});
