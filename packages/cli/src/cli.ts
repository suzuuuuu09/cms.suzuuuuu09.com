import { readFile } from "node:fs/promises";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { MAX_ASSET_UPLOAD_BYTES, imageReferenceForKey } from "@cms/api-contract/assets";
import { formatCjkSpacing } from "@cms/api-contract/formatting";
import {
  type ArticleDocument,
  type ArticleStatus,
  type ArticleSummary,
  type ArticleType,
  cmsSettingsSchema,
  type CmsSettings,
  type CreateArticleInput,
  type ListArticlesMeta,
  type UpdateArticleInput,
} from "@cms/api-contract/schemas";
import packageJson from "../package.json";
import { createApi } from "./api";
import { BUNDLED_DOCS, docTopics, findDoc } from "./docs";
import { CliError, UsageError } from "./errors";
import { type CommandName, HELP } from "./help";
import type { LintText } from "./textlint";

const DEFAULT_API_URL = "https://cms-cli.suzuuuuu09.com";

// Read at build time from package.json, so `--version` never reads a file at runtime.
const VERSION = packageJson.version;

const TYPES = ["blog", "product", "page"] as const satisfies readonly ArticleType[];
const CREATABLE_TYPES = ["blog", "product"] as const satisfies readonly ArticleType[];
const STATUSES = ["draft", "published", "unpublished"] as const satisfies readonly ArticleStatus[];
const CATEGORIES = ["tech", "idea", "private", "work"] as const satisfies readonly NonNullable<
  CreateArticleInput["category"]
>[];

const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const texts = { type: "string", multiple: true } as const;

const COMMON_OPTIONS = {
  json: flag,
  timeout: text,
  debug: flag,
  help: { type: "boolean", short: "h" },
} as const;

const CONTENT_OPTIONS = {
  title: text,
  slug: text,
  tag: texts,
  description: text,
  category: text,
  emoji: text,
  file: text,
  stdin: flag,
} as const;

const COMMAND_OPTIONS = {
  "article list": {
    query: text,
    type: text,
    tag: text,
    status: text,
    limit: text,
    cursor: text,
  },
  "article get": { raw: flag, main: flag },
  "article lint": { file: text, main: flag },
  "article create": { type: text, ...CONTENT_OPTIONS },
  "article update": {
    revision: text,
    ...CONTENT_OPTIONS,
    "clear-title": flag,
    "clear-tags": flag,
    "clear-description": flag,
    "clear-category": flag,
    "clear-emoji": flag,
  },
  "image upload": { article: text, "idempotency-key": text },
  "auth login": {},
  "auth status": {},
  "auth logout": {},
  "docs list": {},
  "docs show": {},
} as const satisfies Record<CommandName, ParseArgsOptionsConfig>;

export interface CliDeps {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  readToken: (origin: string, signal: AbortSignal) => Promise<string>;
  login: (origin: string) => Promise<void>;
  logout: (origin: string, fetchImpl: typeof fetch, signal: AbortSignal) => Promise<void>;
  readStdin: () => Promise<Uint8Array>;
  convertImage?: (
    bytes: Uint8Array,
    image: CmsSettings["image"],
  ) => Promise<{ bytes: Uint8Array; converted: boolean }>;
  lintText?: LintText;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

interface Output {
  data: unknown;
  meta?: unknown;
  /** Printed without --json. */
  human: string;
}

type Api = ReturnType<typeof createApi>;

function parse<T extends ParseArgsOptionsConfig>(args: string[], options: T) {
  try {
    const parsed = parseArgs({
      args,
      options: { ...options, ...COMMON_OPTIONS },
      allowPositionals: true,
    });

    // An unset shell variable must not blank a field; that takes --clear-*.
    for (const [name, value] of Object.entries(parsed.values)) {
      if (value === "" || (Array.isArray(value) && value.includes(""))) {
        throw new UsageError(`--${name} の値が空です。`);
      }
    }
    return parsed;
  } catch (error) {
    throw error instanceof UsageError ? error : new UsageError((error as Error).message);
  }
}

function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[]) {
  if (value !== undefined && !(allowed as readonly string[]).includes(value)) {
    throw new UsageError(`--${name} には ${allowed.join("、")} のいずれかを指定してください。`);
  }
  return value as T | undefined;
}

function required(name: string, value: string | undefined): string {
  if (value === undefined) {
    throw new UsageError(`${name} を指定してください。`);
  }
  return value;
}

function assertPositionals(positionals: string[], expected: number) {
  if (positionals.length > expected) {
    throw new UsageError(`余分な引数があります: ${positionals.slice(expected).join(" ")}`);
  }
}

function clearable<T>(name: string, value: T | undefined, clear: boolean | undefined) {
  if (value !== undefined && clear) {
    throw new UsageError(`--${name} と --clear-${name} は同時に指定できません。`);
  }
  return clear ? null : value;
}

async function readBody(
  { file, stdin }: { file?: string; stdin?: boolean },
  deps: CliDeps,
): Promise<string | undefined> {
  if (file !== undefined && stdin) {
    throw new UsageError("--file と --stdin は同時に指定できません。");
  }
  if (file === undefined && !stdin) {
    return undefined;
  }

  let body: string;
  try {
    const bytes = file === undefined ? await deps.readStdin() : await readFile(file);
    // Fatal, so a file in another encoding is refused instead of saved as broken text.
    body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new CliError("INPUT_UNREADABLE", "本文を読み込めません。", {
      hint: "ファイルの場所と、UTF-8 であることを確認してください。",
      cause: error,
    });
  }

  // Same rule as the Web's manual save (ADR-075); the saved body comes back in the output.
  return formatCjkSpacing(body.replace(/\r\n/g, "\n")).text;
}

// Picked field by field, so a field added to the API does not change the CLI's output.
function toSummaryOutput(article: ArticleSummary) {
  const { id, type, slug, title, tags, status, hasDraft, revision, updatedAt, updatedBy } = article;
  return { id, type, slug, title, tags, status, hasDraft, revision, updatedAt, updatedBy };
}

function documentOutput(article: ArticleDocument): Output {
  const { ref, frontmatterRaw, body } = article;
  const header = `id: ${article.id}\nrevision: ${article.revision}\nstatus: ${article.status}\nref: ${ref}`;

  return {
    data: { ...toSummaryOutput(article), ref, frontmatterRaw, body },
    human: `${header}\n\n---\n${frontmatterRaw}---\n${body}`,
  };
}

function listOutput(items: ArticleSummary[], meta: ListArticlesMeta): Output {
  const { total, nextCursor } = meta;
  const lines = items.map(({ id, status, title }) => `${id}\t${status}\t${title}`);
  const more = nextCursor === null ? "" : `\n続き: --cursor ${nextCursor}`;

  return {
    data: items.map(toSummaryOutput),
    meta: { total, nextCursor },
    human: [...lines, `${items.length} / ${total} 件${more}`].join("\n"),
  };
}

async function listArticles(args: string[], connect: () => Api): Promise<Output> {
  const { values, positionals } = parse(args, COMMAND_OPTIONS["article list"]);
  assertPositionals(positionals, 0);
  const { query, tag, limit, cursor } = values;
  if (limit !== undefined && !(/^\d+$/.test(limit) && Number(limit) >= 1 && Number(limit) <= 100)) {
    throw new UsageError("--limit には 1〜100 の整数を指定してください。");
  }

  const response = await connect().articles.$get({
    query: {
      query,
      tag,
      limit,
      cursor,
      type: oneOf("type", values.type, TYPES),
      status: oneOf("status", values.status, STATUSES),
    },
  });
  const { data, meta } = await response.json();
  return listOutput(data, meta);
}

async function getArticle(args: string[], connect: () => Api): Promise<Output | string> {
  const { values, positionals } = parse(args, COMMAND_OPTIONS["article get"]);
  assertPositionals(positionals, 1);
  const id = required("記事ID", positionals[0]);
  if (values.raw && values.json) {
    throw new UsageError("--raw と --json は同時に指定できません。");
  }

  const ref = values.main ? "main" : "draft";
  const response = await connect().articles.item.$get({ query: { id, ref } });
  const { data } = await response.json();
  return values.raw ? data.body : documentOutput(data);
}

async function createArticle(args: string[], connect: () => Api, deps: CliDeps): Promise<Output> {
  const { values, positionals } = parse(args, COMMAND_OPTIONS["article create"]);
  assertPositionals(positionals, 0);

  const input: CreateArticleInput = {
    type: required("--type", oneOf("type", values.type, CREATABLE_TYPES)) as "blog" | "product",
    slug: required("--slug", values.slug),
    title: values.title,
    tags: values.tag,
    description: values.description,
    category: oneOf("category", values.category, CATEGORIES),
    emoji: values.emoji,
    body: await readBody(values, deps),
  };

  const response = await connect().articles.$post({ json: input });
  return documentOutput((await response.json()).data);
}

async function updateArticle(args: string[], connect: () => Api, deps: CliDeps): Promise<Output> {
  const { values, positionals } = parse(args, COMMAND_OPTIONS["article update"]);
  assertPositionals(positionals, 1);
  const id = required("記事ID", positionals[0]);
  const revision = required("--revision", values.revision);
  if (values.tag && values["clear-tags"]) {
    throw new UsageError("--tag と --clear-tags は同時に指定できません。");
  }

  const category = oneOf("category", values.category, CATEGORIES);
  const changes: Omit<UpdateArticleInput, "id" | "revision"> = {
    title: clearable("title", values.title, values["clear-title"]),
    slug: values.slug,
    tags: values.tag,
    clearTags: values["clear-tags"],
    description: clearable("description", values.description, values["clear-description"]),
    category: clearable("category", category, values["clear-category"]),
    emoji: clearable("emoji", values.emoji, values["clear-emoji"]),
    body: await readBody(values, deps),
  };
  if (Object.values(changes).every((value) => value === undefined)) {
    throw new UsageError("更新する項目を指定してください。");
  }
  // A failed command in front of the pipe sends nothing, which would wipe the article.
  if (changes.body === "") {
    throw new CliError("EMPTY_BODY", "本文が空なので、更新を中止しました。", {
      hint: "入力を確認してください。本文を空にする操作は Web で行います。",
    });
  }

  const response = await connect().articles.item.$patch({ json: { id, revision, ...changes } });
  return documentOutput((await response.json()).data);
}

async function lintArticle(args: string[], connect: () => Api, deps: CliDeps): Promise<Output> {
  const { values, positionals } = parse(args, COMMAND_OPTIONS["article lint"]);
  assertPositionals(positionals, 1);
  const id = positionals[0];
  if (values.file !== undefined && id !== undefined) {
    throw new UsageError("--file と記事IDは同時に指定できません。");
  }
  if (values.file !== undefined && values.main) {
    throw new UsageError("--main は --file と同時に指定できません。");
  }
  if (values.file === undefined && id === undefined) {
    throw new UsageError("記事IDか --file を指定してください。");
  }

  const lintText = deps.lintText;
  if (!lintText) {
    throw new CliError(
      "TEXTLINT_UNAVAILABLE",
      "校正用の textlint ワーカーが見つかりませんでした。",
      {
        hint: "`pnpm --filter @cms/cli install:local` を再実行して、校正用のファイルを置き直してください。",
      },
    );
  }

  // The body is linted as written: unlike a save, 校正 does not apply the
  // CJK spacing formatting first (ADR-047, ADR-081).
  let body: string;
  if (values.file !== undefined) {
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(values.file));
    } catch (error) {
      throw new CliError("INPUT_UNREADABLE", "本文を読み込めません。", {
        hint: "ファイルの場所と、UTF-8 であることを確認してください。",
        cause: error,
      });
    }
  } else {
    const ref = values.main ? "main" : "draft";
    const response = await connect().articles.item.$get({
      query: { id: required("記事ID", id), ref },
    });
    body = (await response.json()).data.body;
  }

  // The body never leaves the machine for linting, but the synced rules do
  // come from the server on every run, so CLI and Web agree (ADR-081).
  const settingsResponse = await connect().settings.$get();
  const settingsBody = (await settingsResponse.json().catch(() => null)) as {
    data?: { settings?: unknown };
  } | null;
  const settings = cmsSettingsSchema.safeParse(settingsBody?.data?.settings);
  if (!settings.success) {
    throw new CliError(
      "SETTINGS_UNSUPPORTED",
      "サーバーの設定の形式に対応していないため、校正できませんでした。",
      {
        hint: "CLI を更新してください（pnpm --filter @cms/cli install:local）",
        cause: settings.error,
      },
    );
  }

  const messages = await lintText({ text: body, rules: settings.data.textlint.rules });
  const human =
    messages.length === 0
      ? "指摘はありません"
      : messages
          .map(
            (message) =>
              `${message.line}:${message.column} ${message.ruleId} ${message.message.replace(/\r\n|\r|\n/g, " ")}`,
          )
          .join("\n");

  return { data: { messages }, human };
}

async function uploadImage(args: string[], connect: () => Api, deps: CliDeps): Promise<Output> {
  const { values, positionals } = parse(args, COMMAND_OPTIONS["image upload"]);
  assertPositionals(positionals, 1);
  const file = required("ファイル", positionals[0]);
  const articleId = required("--article", values.article);

  const convertImage = deps.convertImage;
  if (!convertImage) {
    throw new CliError("BUN_REQUIRED", "画像の変換には Bun が必要です。", {
      hint: "Bun をインストールするか、`bun` で CLI を実行してください。",
    });
  }

  let bytes: Uint8Array;
  try {
    bytes = await readFile(file);
  } catch (error) {
    throw new CliError("INPUT_UNREADABLE", "画像ファイルを読み込めませんでした。", {
      hint: "ファイルの場所を確認してください。",
      cause: error,
    });
  }

  // The server's stored image settings drive every conversion (ADR-077).
  // Anything else would silently convert with rules the user did not choose.
  const settingsResponse = await connect().settings.$get();
  const settingsBody = (await settingsResponse.json().catch(() => null)) as {
    data?: { settings?: unknown };
  } | null;
  const settings = cmsSettingsSchema.safeParse(settingsBody?.data?.settings);
  if (!settings.success) {
    throw new CliError(
      "SETTINGS_UNSUPPORTED",
      "サーバーの設定の形式に対応していないため、画像を変換できませんでした。",
      {
        hint: "CLI を更新してください（pnpm --filter @cms/cli install:local）",
        cause: settings.error,
      },
    );
  }

  const converted = await convertImage(bytes, settings.data.image);
  if (converted.bytes.length > MAX_ASSET_UPLOAD_BYTES) {
    throw new CliError(
      "PAYLOAD_TOO_LARGE",
      "変換後の画像が大きすぎます（10 MB を超えているため送れません）。",
    );
  }

  const idempotencyKey = values["idempotency-key"] ?? crypto.randomUUID();
  const unknownResult = (code: string, message: string, cause?: unknown) =>
    new CliError(code, message, {
      hint: `保存されたかどうか不明です。同じ操作を --idempotency-key ${idempotencyKey} を付けて再実行すると、二重に保存されません。`,
      cause,
    });

  let body: { data?: { key?: unknown } } | null;
  try {
    // The RPC client carries a raw body through `init`, past the JSON `args`
    // it builds itself; the converted WebP is the whole request body (ADR-068).
    // A fresh connection, so the conversion above does not use up the upload's time.
    const response = await connect().assets.$post(
      { query: { articleId } },
      {
        headers: { "Content-Type": "image/webp", "Idempotency-Key": idempotencyKey },
        init: { body: new Uint8Array(converted.bytes) },
      },
    );
    body = await response.json().catch(() => null);
  } catch (error) {
    if (
      error instanceof CliError &&
      (error.code === "TIMEOUT" ||
        error.code === "NETWORK_ERROR" ||
        error.code === "UNEXPECTED_RESPONSE")
    ) {
      throw unknownResult(error.code, error.message, error);
    }
    throw error;
  }

  // A 2xx without a key may still have stored the image, so the key to retry with must be shown.
  const key = body?.data?.key;
  if (typeof key !== "string") {
    throw unknownResult("UNEXPECTED_RESPONSE", "API の応答が正しくありません。");
  }

  const markdown = imageReferenceForKey(key);
  return {
    data: { key, markdown, articleId, idempotencyKey, converted: converted.converted },
    human: `${markdown}\nkey: ${key}\nidempotency-key: ${idempotencyKey}\nconverted: ${converted.converted ? "yes" : "no"}`,
  };
}

function listDocs(args: string[]): Output {
  const { positionals } = parse(args, COMMAND_OPTIONS["docs list"]);
  assertPositionals(positionals, 0);

  return {
    data: BUNDLED_DOCS.map(({ topic, title, description }) => ({ topic, title, description })),
    human: BUNDLED_DOCS.map(({ topic, description }) => `${topic}\t${description}`).join("\n"),
  };
}

function showDoc(args: string[]): Output {
  const { positionals } = parse(args, COMMAND_OPTIONS["docs show"]);
  assertPositionals(positionals, 1);

  const topic = positionals[0];
  if (topic === undefined) {
    throw new UsageError(`topic を指定してください。利用可能な topic: ${docTopics().join("、")}`);
  }
  const doc = findDoc(topic);
  if (doc === undefined) {
    throw new UsageError(
      `未知の topic です: ${topic}。利用可能な topic: ${docTopics().join("、")}`,
    );
  }

  return {
    data: { topic: doc.topic, title: doc.title, body: doc.body },
    human: doc.body,
  };
}

async function authStatus(origin: string, connect: () => Api): Promise<Output> {
  const response = await connect().session.$get();
  const { actor, email } = (await response.json()).data;
  return {
    data: { actor, email, apiUrl: origin },
    human: `ログイン中: ${email}（${actor}）\n接続先: ${origin}`,
  };
}

function readOrigin(env: CliDeps["env"]): string {
  const value = env.CMS_API_URL || DEFAULT_API_URL;
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (url?.protocol !== "https:") {
    throw new UsageError("CMS_API_URL には https:// で始まる URL を指定してください。");
  }
  return url.origin;
}

function readTimeout(value: string | undefined): number {
  const seconds = Number(value ?? 30);
  // Node fires a longer timer at once.
  if (!(seconds > 0 && seconds <= 86_400)) {
    throw new UsageError("--timeout には 0 より大きく 86400 以下の秒数を指定してください。");
  }
  return Math.ceil(seconds * 1000);
}

async function run(argv: string[], deps: CliDeps): Promise<Output | string> {
  const [group, action, ...args] = argv;
  const name = `${group} ${action}`;
  if (!Object.hasOwn(COMMAND_OPTIONS, name)) {
    // Like --help: no origin, token, or network is touched.
    if (argv.includes("--version") || argv.includes("-V")) {
      return {
        data: { version: VERSION },
        human: `cms ${VERSION}\nDocs: cms docs list / cms docs show <topic>`,
      };
    }
    if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
      return `${HELP[""]}\n`;
    }
    throw new UsageError(`コマンドがありません: ${argv.slice(0, 2).join(" ")}`);
  }

  const command = name as CommandName;
  const { values, positionals } = parse(args, COMMAND_OPTIONS[command]);
  if (values.help) {
    return `${HELP[command]}\n`;
  }

  // Bundled docs are read locally only: no origin, token, or network is touched.
  if (command === "docs list") {
    return listDocs(args);
  }
  if (command === "docs show") {
    return showDoc(args);
  }

  const origin = readOrigin(deps.env);
  const timeout = readTimeout(values.timeout);
  const connect = () => {
    // Started here, so waiting for stdin does not use up the time.
    const signal = AbortSignal.timeout(timeout);
    return createApi({
      origin,
      signal,
      fetch: deps.fetch,
      readToken: () => deps.readToken(origin, signal),
      debug: (line) => {
        if (values.debug) {
          deps.stderr(`debug: ${line}\n`);
        }
      },
    });
  };

  switch (command) {
    case "article list":
      return listArticles(args, connect);
    case "article get":
      return getArticle(args, connect);
    case "article create":
      return createArticle(args, connect, deps);
    case "article update":
      return updateArticle(args, connect, deps);
    case "article lint":
      return lintArticle(args, connect, deps);
    case "image upload":
      return uploadImage(args, connect, deps);
    case "auth status":
      assertPositionals(positionals, 0);
      return authStatus(origin, connect);
    case "auth login":
      assertPositionals(positionals, 0);
      await deps.login(origin);
      return { data: { loggedIn: true, apiUrl: origin }, human: "ログインしました。" };
    case "auth logout":
      assertPositionals(positionals, 0);
      await deps.logout(origin, deps.fetch, AbortSignal.timeout(timeout));
      return {
        data: { loggedIn: false, apiUrl: origin },
        human: "この端末のログイン情報を消しました。",
      };
  }
}

function toCliError(error: unknown): CliError {
  if (error instanceof CliError) {
    return error;
  }
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return new CliError("TIMEOUT", "時間内に応答がありませんでした。", {
      hint: "接続を確認してください。",
    });
  }
  return new CliError("INTERNAL_ERROR", error instanceof Error ? error.message : String(error));
}

/** Runs one command and returns its exit code. */
export async function runCli(argv: string[], deps: CliDeps): Promise<0 | 1 | 2> {
  const json = argv.includes("--json");

  try {
    const output = await run(argv, deps);
    if (typeof output === "string") {
      deps.stdout(output);
    } else if (json) {
      deps.stdout(`${JSON.stringify({ data: output.data, meta: output.meta })}\n`);
    } else {
      deps.stdout(output.human.endsWith("\n") ? output.human : `${output.human}\n`);
    }
    return 0;
  } catch (cause) {
    const error = toCliError(cause);
    const { code, message, hint, details } = error;

    if (json) {
      deps.stderr(`${JSON.stringify({ error: { code, message, hint, details } })}\n`);
    } else {
      const lines = [`${code}: ${message}`, hint, details && JSON.stringify(details)];
      deps.stderr(`${lines.filter(Boolean).join("\n")}\n`);
    }
    return error instanceof UsageError ? 2 : 1;
  }
}
