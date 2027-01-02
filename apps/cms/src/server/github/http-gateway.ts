import { CmsApiHttpError, MANAGED_FIXED_PAGES } from "@cms/api-contract/schemas";
import { importPKCS8, SignJWT } from "jose";
import {
  type ArticleFile,
  type FileAtCommit,
  GitHubError,
  type GitHubGateway,
  type NewCommit,
  type RefUpdate,
  type WorkflowRunInfo,
} from "./gateway";

const API = "https://api.github.com";

// GitHub asks for at least one second between writes (secondary rate limit).
const WRITE_INTERVAL_MS = 1100;

const REQUEST_TIMEOUT_MS = 10_000;

const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface GitHubAppConfig {
  appId: string;
  /** PKCS#8 PEM. Workers' WebCrypto cannot read the PKCS#1 key GitHub issues. */
  privateKey: string;
  owner: string;
  repo: string;
}

export interface GitHubTokenConfig {
  owner: string;
  repo: string;
  token: string;
}

const ENV_KEYS = {
  appId: "GITHUB_APP_ID",
  privateKey: "GITHUB_APP_PRIVATE_KEY",
  owner: "GITHUB_CONTENT_OWNER",
  repo: "GITHUB_CONTENT_REPO",
} as const;

export function loadGitHubAppConfigFromEnv(env: Record<string, unknown>): GitHubAppConfig | null {
  const entries = Object.entries(ENV_KEYS).map(([field, key]) => {
    const value = env[key];
    return [field, typeof value === "string" && value.trim() !== "" ? value : undefined] as const;
  });

  const missing = entries.filter(([, value]) => value === undefined);
  if (missing.length === entries.length && import.meta.env.DEV) {
    return null;
  }
  if (missing.length > 0) {
    const names = missing.map(([field]) => ENV_KEYS[field as keyof typeof ENV_KEYS]);
    throw new CmsApiHttpError(500, "UPSTREAM_MISCONFIGURED", `Missing ${names.join(", ")}.`, {
      hint: "Set all four GitHub variables. Only local development may omit all of them to use the mock store.",
    });
  }

  return Object.fromEntries(entries) as unknown as GitHubAppConfig;
}

function retryAfterSeconds(response: Response): number | undefined {
  const retryAfter = Number(response.headers.get("retry-after"));
  if (retryAfter > 0) {
    return retryAfter;
  }
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  return reset > 0 ? Math.max(1, reset - Math.floor(Date.now() / 1000)) : undefined;
}

async function errorFor(response: Response, what: string): Promise<GitHubError> {
  const rateLimited =
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get("x-ratelimit-remaining") === "0" ||
        response.headers.has("retry-after")));

  if (rateLimited || response.status >= 500) {
    return new GitHubError(
      "unavailable",
      `${what} -> ${response.status}`,
      retryAfterSeconds(response),
    );
  }
  // The body is not included: it may echo repository names into logs.
  return new GitHubError("misconfigured", `${what} -> ${response.status}`);
}

function refPath(name: string): string {
  return name
    .replace(/^refs\//, "")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
}

const BLOB_FIELDS = "... on Blob { oid text isTruncated }";

// Optional because a non-blob object at the path matches no fragment and arrives as `{}`.
interface GraphQLBlob {
  oid?: string;
  text?: string | null;
  isTruncated?: boolean;
}

function articleFile(path: string, blob: GraphQLBlob | null | undefined): ArticleFile | null {
  if (!blob?.oid) {
    return null;
  }
  // Text is null for binary blobs and cut short for large ones; saving either would corrupt the article.
  if (typeof blob.text !== "string" || blob.isTruncated) {
    throw new Error(`'${path}' is not a readable Markdown file.`);
  }
  return { path, blobOid: blob.oid, text: blob.text };
}

export function createHttpGitHubGateway(
  config: GitHubAppConfig | GitHubTokenConfig,
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): GitHubGateway {
  const repoPath = `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  const staticToken = "token" in config ? config.token : undefined;

  // ponytail: cached per Worker instance; another instance fetches its own token (ADR-059).
  let token: { value: string; expiresAt: number } | undefined;
  let repositoryId: string | undefined;
  let writeQueue: Promise<unknown> = Promise.resolve();
  let lastWriteAt = 0;

  async function send(
    url: string,
    init: RequestInit & { headers: Record<string, string> },
    what: string,
  ): Promise<Response> {
    try {
      return await fetchImpl(url, {
        ...init,
        // GitHub answers 403 without a User-Agent, and Workers do not send one by default.
        headers: { "user-agent": "cms-web", ...init.headers },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new GitHubError("unavailable", `${what}: ${(error as Error).message}`);
    }
  }

  async function appJwt(appConfig: GitHubAppConfig): Promise<string> {
    let key: CryptoKey;
    try {
      key = await importPKCS8(appConfig.privateKey, "RS256");
    } catch {
      throw new GitHubError("misconfigured", `${ENV_KEYS.privateKey} is not a PKCS#8 RSA key.`);
    }

    const now = Math.floor(Date.now() / 1000);
    return (
      new SignJWT({})
        .setProtectedHeader({ alg: "RS256" })
        .setIssuer(appConfig.appId)
        // Backdated for clock drift, as GitHub recommends; GitHub caps the lifetime at 10 minutes.
        .setIssuedAt(now - 60)
        .setExpirationTime(now + 540)
        .sign(key)
    );
  }

  async function installationToken(): Promise<string> {
    if (staticToken !== undefined) {
      return staticToken;
    }
    if (token && token.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) {
      return token.value;
    }

    const headers = {
      authorization: `Bearer ${await appJwt(config as GitHubAppConfig)}`,
      accept: "application/vnd.github+json",
    };

    const installation = await send(`${API}${repoPath}/installation`, { headers }, "installation");
    if (!installation.ok) {
      throw await errorFor(installation, "GET installation");
    }
    const { id } = (await installation.json()) as { id: number };

    // Actions read is deliberately not asked for here: until the App is
    // granted it, GitHub rejects a token request naming an ungranted
    // permission, which would stop every article operation (ADR-083).
    const response = await send(
      `${API}/app/installations/${id}/access_tokens`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          repositories: [config.repo],
          permissions: { contents: "write", metadata: "read" },
        }),
      },
      "access token",
    );
    if (!response.ok) {
      throw await errorFor(response, "POST access_tokens");
    }
    const body = (await response.json()) as { token: string; expires_at: string };
    token = { value: body.token, expiresAt: Date.parse(body.expires_at) };
    return token.value;
  }

  async function actionsReadToken(): Promise<string | null> {
    if (staticToken !== undefined) {
      return staticToken;
    }
    const headers = {
      authorization: `Bearer ${await appJwt(config as GitHubAppConfig)}`,
      accept: "application/vnd.github+json",
    };

    const installation = await send(`${API}${repoPath}/installation`, { headers }, "installation");
    if (!installation.ok) {
      throw await errorFor(installation, "GET installation");
    }
    const { id } = (await installation.json()) as { id: number };

    const response = await send(
      `${API}/app/installations/${id}/access_tokens`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          repositories: [config.repo],
          permissions: { actions: "read", metadata: "read" },
        }),
      },
      "access token (actions read)",
    );
    if (response.status === 403 || response.status === 422) {
      return null;
    }
    if (!response.ok) {
      throw await errorFor(response, "POST access_tokens (actions read)");
    }
    const body = (await response.json()) as { token: string };
    return body.token;
  }

  async function headers() {
    return {
      authorization: `Bearer ${await installationToken()}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    };
  }

  function asWrite<T>(run: () => Promise<T>): Promise<T> {
    const result = writeQueue.then(async () => {
      const wait = lastWriteAt + WRITE_INTERVAL_MS - Date.now();
      if (wait > 0) {
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      try {
        return await run();
      } finally {
        lastWriteAt = Date.now();
      }
    });
    writeQueue = result.catch(() => undefined);
    return result;
  }

  async function rest<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await send(
      `${API}${repoPath}${path}`,
      {
        method,
        headers: await headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      `${method} ${path}`,
    );
    if (!response.ok) {
      throw await errorFor(response, `${method} ${path}`);
    }
    return (await response.json()) as T;
  }

  async function graphql<T>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<{ data?: T; errors?: Array<{ type?: string; message: string }> }> {
    const response = await send(
      `${API}/graphql`,
      { method: "POST", headers: await headers(), body: JSON.stringify({ query, variables }) },
      "graphql",
    );
    if (!response.ok) {
      throw await errorFor(response, "POST graphql");
    }
    return (await response.json()) as {
      data?: T;
      errors?: Array<{ type?: string; message: string }>;
    };
  }

  /**
   * With `missingIsNull`, NOT_FOUND errors leave their field null instead of
   * failing: `Commit.file(path:)` reports an absent path that way.
   */
  async function query<T>(
    text: string,
    variables: Record<string, unknown> = {},
    { missingIsNull = false } = {},
  ): Promise<T> {
    const result = await graphql<T>(text, { owner: config.owner, name: config.repo, ...variables });
    const errors = (result.errors ?? []).filter(
      (error) => !(missingIsNull && error.type === "NOT_FOUND"),
    );

    if (errors.length > 0 || !result.data) {
      const kind = errors.some((e) => e.type === "RATE_LIMITED") ? "unavailable" : "misconfigured";
      throw new GitHubError(kind, `graphql query: ${errors[0]?.type ?? "no data"}`);
    }
    return result.data;
  }

  async function getRepositoryId(): Promise<string> {
    if (!repositoryId) {
      const data = await query<{ repository: { id: string } }>(
        "query ($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id } }",
      );
      repositoryId = data.repository.id;
    }
    return repositoryId;
  }

  return {
    async readRef(name) {
      const response = await send(
        `${API}${repoPath}/git/ref/${refPath(name)}`,
        { headers: await headers() },
        "GET ref",
      );
      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        throw await errorFor(response, "GET ref");
      }
      const body = (await response.json()) as { ref: string; object: { sha: string } };
      return !Array.isArray(body) && body.ref === name ? body.object.sha : null;
    },

    async listRefs(prefix) {
      const refs: Array<{ name: string; oid: string }> = [];
      let url: string | undefined = `${API}${repoPath}/git/matching-refs/${refPath(prefix)}`;

      // ADR-057: follow `Link: rel="next"` because the page size is not documented.
      while (url) {
        const response = await send(url, { headers: await headers() }, "GET matching-refs");
        if (!response.ok) {
          throw await errorFor(response, "GET matching-refs");
        }
        const page = (await response.json()) as Array<{ ref: string; object: { sha: string } }>;
        refs.push(...page.map((ref) => ({ name: ref.ref, oid: ref.object.sha })));
        url = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
      }
      return refs;
    },

    async readSyncState() {
      let mainOid: string | null = null;
      const draftRefs: Array<{ name: string; oid: string }> = [];
      let after: string | null = null;

      do {
        const data: {
          repository: {
            main: { target: { oid: string } } | null;
            drafts: {
              pageInfo: { hasNextPage: boolean; endCursor: string | null };
              nodes: Array<{
                prefix: string;
                name: string;
                target: { oid: string } | null;
              } | null>;
            };
          } | null;
        } = await query(
          `query ($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) {
            main: ref(qualifiedName: "refs/heads/main") { target { oid } }
            drafts: refs(refPrefix: "refs/heads/draft/", first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes { prefix name target { oid } }
            }
          } }`,
          { after },
        );

        const repository = data.repository;
        if (!repository?.main) {
          throw new GitHubError(
            "misconfigured",
            "The content repository or its main branch is missing.",
          );
        }
        mainOid = repository.main.target.oid;

        for (const node of repository.drafts.nodes) {
          if (node?.target?.oid) {
            draftRefs.push({ name: `${node.prefix}${node.name}`, oid: node.target.oid });
          }
        }
        after = repository.drafts.pageInfo.hasNextPage
          ? repository.drafts.pageInfo.endCursor
          : null;
      } while (after);

      return { mainOid, draftRefs };
    },

    async readMainArticles() {
      const head = await query<{
        repository: { ref: { target: { oid: string; committedDate: string } } | null };
      }>(
        `query ($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
          ref(qualifiedName: "refs/heads/main") { target { oid ... on Commit { committedDate } } }
        } }`,
      );
      if (!head.repository.ref) {
        throw new GitHubError("misconfigured", "The content repository has no main branch.");
      }
      const { oid, committedDate } = head.repository.ref.target;

      const pages = MANAGED_FIXED_PAGES.map(
        (page, i) => `page${i}: object(expression: "${oid}:${page}") { ${BLOB_FIELDS} }`,
      ).join("\n");
      const data = await query<{
        repository: Record<
          string,
          | ({
              entries?: Array<{ path: string; object: GraphQLBlob | null }>;
            } & Partial<GraphQLBlob>)
          | null
        >;
      }>(
        `query ($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
          blog: object(expression: "${oid}:blog") { ... on Tree { entries { path object { ${BLOB_FIELDS} } } } }
          product: object(expression: "${oid}:product") { ... on Tree { entries { path object { ${BLOB_FIELDS} } } } }
          ${pages}
        } }`,
      );

      const files: ArticleFile[] = [];
      for (const dir of [data.repository.blog, data.repository.product]) {
        for (const entry of dir?.entries ?? []) {
          if (entry.path.endsWith(".md") && entry.object?.oid) {
            const file = articleFile(entry.path, entry.object);
            if (file) files.push(file);
          }
        }
      }
      MANAGED_FIXED_PAGES.forEach((page, i) => {
        const file = articleFile(page, data.repository[`page${i}`] as GraphQLBlob | null);
        if (file) files.push(file);
      });

      return { commitOid: oid, committedDate, files };
    },

    async readFiles(requests) {
      if (requests.length === 0) {
        return [];
      }

      // ponytail: one query for every request; batch it if drafts ever reach GraphQL's node limits.
      const declarations = requests
        .map((_, i) => `$o${i}: GitObjectID!, $p${i}: String!`)
        .join(", ");
      const fields = requests
        .map(
          (_, i) => `f${i}: object(oid: $o${i}) { ... on Commit {
            oid committedDate message file(path: $p${i}) { object { ${BLOB_FIELDS} } }
          } }`,
        )
        .join("\n");
      const variables = Object.fromEntries(
        requests.flatMap((request, i) => [
          [`o${i}`, request.commitOid],
          [`p${i}`, request.path],
        ]),
      );

      const data = await query<{
        repository: Record<
          string,
          {
            oid: string;
            committedDate: string;
            message: string;
            file: { object: GraphQLBlob | null } | null;
          } | null
        >;
      }>(
        `query ($owner: String!, $name: String!, ${declarations}) { repository(owner: $owner, name: $name) { ${fields} } }`,
        variables,
        { missingIsNull: true },
      );

      return requests.map((request, i): FileAtCommit => {
        const commit = data.repository[`f${i}`];
        if (!commit) {
          throw new GitHubError("unavailable", "A commit named by a ref could not be read.");
        }
        return {
          commitOid: commit.oid,
          committedDate: commit.committedDate,
          message: commit.message,
          file: articleFile(request.path, commit.file?.object),
        };
      });
    },

    async readTextFile(commitOid, path) {
      const what = "GET contents";
      const response = await send(
        `${API}${repoPath}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${commitOid}`,
        { headers: { ...(await headers()), accept: "application/vnd.github.raw+json" } },
        what,
      );
      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        throw await errorFor(response, what);
      }
      return new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
    },

    async listCommits(headOid, page) {
      const commits = await rest<
        Array<{
          sha: string;
          parents: Array<{ sha: string }>;
          commit: { message: string; committer: { date: string } | null };
        }>
      >("GET", `/commits?sha=${headOid}&per_page=100&page=${page}`);

      return commits.map((item) => ({
        oid: item.sha,
        parentOids: item.parents.map((parent) => parent.sha),
        committedDate: item.commit.committer?.date ?? "",
        message: item.commit.message,
      }));
    },

    async createCommit({ parentOid, message, files, date }: NewCommit) {
      let tree: string | undefined;
      let parents: string[] = [];

      if (parentOid !== null) {
        const parent = await rest<{ tree: { sha: string } }>("GET", `/git/commits/${parentOid}`);
        tree = parent.tree.sha;
        parents = [parentOid];
      }

      if (files.length > 0) {
        // Inline content creates the blobs with the tree, saving a write per file.
        const created = await asWrite(() =>
          rest<{ sha: string }>("POST", "/git/trees", {
            ...(tree !== undefined ? { base_tree: tree } : {}),
            // `sha: null` deletes the path from the tree (ADR-082).
            tree: files.map((file) =>
              file.text === null
                ? { path: file.path, mode: "100644", type: "blob", sha: null }
                : { path: file.path, mode: "100644", type: "blob", content: file.text },
            ),
          }),
        );
        tree = created.sha;
      }

      const identity =
        date !== undefined
          ? {
              author: { name: "cms-migration", email: "cms-migration@example.com", date },
              committer: { name: "cms-migration", email: "cms-migration@example.com", date },
            }
          : {};
      const commit = await asWrite(() =>
        rest<{ sha: string }>("POST", "/git/commits", { message, tree, parents, ...identity }),
      );
      return commit.sha;
    },

    async listRunsForCommit(commitSha: string): Promise<WorkflowRunInfo[] | null> {
      const actionsToken = await actionsReadToken();
      if (actionsToken === null) {
        return null;
      }
      const response = await send(
        `${API}${repoPath}/actions/runs?head_sha=${encodeURIComponent(commitSha)}&event=push`,
        {
          headers: {
            authorization: `Bearer ${actionsToken}`,
            accept: "application/vnd.github+json",
          },
        },
        "GET actions runs",
      );
      // Without the Actions read permission GitHub answers 403 (and 404 for a
      // repository it cannot show); the deploy status is then unknown, not an error.
      if (response.status === 403 || response.status === 404) {
        return null;
      }
      if (!response.ok) {
        throw await errorFor(response, "GET actions runs");
      }
      const body = (await response.json()) as {
        workflow_runs?: Array<{ status: string; conclusion: string | null; html_url: string }>;
      };
      return (body.workflow_runs ?? []).map((run) => ({
        status: run.status,
        conclusion: run.conclusion ?? null,
        htmlUrl: run.html_url,
      }));
    },

    async updateRefs(updates: RefUpdate[], beforeSend?: () => Promise<void>) {
      const id = await getRepositoryId();
      const result = await asWrite(async () => {
        await beforeSend?.();
        return graphql(
          `
            mutation ($repositoryId: ID!, $refUpdates: [RefUpdate!]!) {
              updateRefs(input: { repositoryId: $repositoryId, refUpdates: $refUpdates }) {
                clientMutationId
              }
            }
          `,
          { repositoryId: id, refUpdates: updates },
        );
      });
      // A refusal arrives as HTTP 200 with errors and does not say which condition failed (ADR-055).
      if (result.errors?.length) {
        throw new GitHubError("rejected", `updateRefs: ${result.errors[0]?.type ?? "refused"}`);
      }
    },

    async containsCommit(headOid: string, commitOid: string): Promise<boolean> {
      const comparison = await rest<{ status: string }>(
        "GET",
        `/compare/${commitOid}...${headOid}?per_page=1`,
      );
      if (comparison.status === "ahead" || comparison.status === "identical") {
        return true;
      }
      if (comparison.status === "behind" || comparison.status === "diverged") {
        return false;
      }
      throw new GitHubError("unavailable", `compare returned unknown status: ${comparison.status}`);
    },
  };
}
