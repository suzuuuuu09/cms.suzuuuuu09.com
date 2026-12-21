// Runs the real publish and the real sweep against each other in every order of
// the calls that touch shared state, with one pause at every possible point (ADR-108).
import type { CmsApiPrincipal } from "@cms/api-contract/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createGitHubArticleHandlers } from "@/server/github/article-store";
import { readSweepArticles } from "@/server/github/sweep-articles";
import { PUBLIC_COPY_GRACE_MS } from "@/server/r2/public-copies";
import { sweepPublicCopies } from "@/server/r2/public-copy-sweep";
import { FakeAssetBucket, fakeReserve, webpBytes } from "./fake-asset-bucket";
import { FakeGitHub } from "./fake-github";
import { createFakePublicCopies } from "./fake-public-copies";
import { sha256Hex } from "./test-utils";

const web: CmsApiPrincipal = { actor: "web", email: "owner@example.com", aud: "web-aud" };
const KEY = "assets/post-1700000000000-0123abcd.webp";
const ARTICLE = "blog/post.md";
const MAIN = "refs/heads/main";
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

type ActorName = "publish" | "sweep";
type Start = "unused copy is due" | "nothing copied yet";

/** Makes an actor stop before each shared call until the schedule lets it make one more. */
class Actor {
  private resume: (() => void) | undefined;
  private notifyIdle: (() => void) | undefined;
  finished = false;

  gate = async <T>(call: () => Promise<T>): Promise<T> => {
    await new Promise<void>((resolve) => {
      this.resume = resolve;
      this.notifyIdle?.();
    });
    return call();
  };

  /** Runs until the next shared call or the end. */
  async run(start: () => void): Promise<void> {
    const idle = new Promise<void>((resolve) => {
      this.notifyIdle = resolve;
    });
    start();
    await idle;
  }

  step(): Promise<void> {
    return this.run(() => this.resume?.());
  }

  finish = () => {
    this.finished = true;
    this.notifyIdle?.();
  };
}

const bytes = webpBytes("image");
const sha256 = await sha256Hex(bytes);

async function playSchedule(start: Start, choices: number[], pauseMs: number) {
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const github = new FakeGitHub({});
  const draftBucket = new FakeAssetBucket();
  const publicBucket = new FakeAssetBucket();
  const tracker = createFakePublicCopies(now);
  draftBucket.seed(KEY, bytes, { sha256 }, "image/webp");

  const actors: Record<ActorName, Actor> = { publish: new Actor(), sweep: new Actor() };
  const { publish, sweep } = actors;
  let deleteStarted = false;

  const draft = await github.createCommit({
    parentOid: github.refs.get(MAIN) ?? null,
    message: "Draft",
    files: [
      {
        path: ARTICLE,
        text: `---\ntitle: Post\nslug: post\ndescription: Post\ncategory: tech\ntags: []\nisPublish: false\n---\n![[${KEY}]]\n`,
      },
    ],
  });
  github.refs.set(`refs/heads/draft/${ARTICLE}`, draft);

  if (start === "unused copy is due") {
    publicBucket.seed(KEY, bytes, { sha256 }, "image/webp");
    tracker.raw.track(KEY);
    tracker.raw.finishSweep([{ key: KEY, outcome: "unused" }], clock - PUBLIC_COPY_GRACE_MS);
  }

  const handlers = createGitHubArticleHandlers(
    Object.assign(Object.create(github) as FakeGitHub, {
      updateRefs: (updates: Parameters<FakeGitHub["updateRefs"]>[0]) =>
        publish.gate(() => github.updateRefs(updates)),
    }),
    {
      now: () => new Date(clock),
      sleep: async () => {},
      assetUpload: {
        bucket: draftBucket,
        reserveR2Write: fakeReserve({ ok: true, reservationId: 1 }).reserveR2Write,
        assetIndex: tracker.assetIndex,
        publicStorage: {
          bucket: {
            get: (key) => publicBucket.get(key),
            head: (key) => publish.gate(() => publicBucket.head(key)),
            put: (key, value, options) => publish.gate(() => publicBucket.put(key, value, options)),
          },
          copies: {
            ...tracker.store,
            protect: (keys) => publish.gate(() => tracker.store.protect(keys)),
            track: (key) => publish.gate(() => tracker.store.track(key)),
          },
        },
      },
    },
  );

  const [ref] = await github.listRefs("refs/heads/draft/");
  let published = false;
  await publish.run(() => {
    // Gated before it begins, so a publish can also start after the pause.
    void publish
      .gate(() => handlers.publishArticle(web, { id: ARTICLE, revision: `v1:d:${ref?.oid}` }))
      .then(
        () => {
          published = true;
        },
        (error: { status?: number }) => {
          // Only a refusal the design names may end a publish.
          if (error.status !== 503) {
            throw error;
          }
        },
      )
      .finally(publish.finish);
  });

  const runSweep = (gate: Actor["gate"]) =>
    sweepPublicCopies({
      publicBucket: {
        get: (key) => publicBucket.get(key),
        put: (key, value, options) => publicBucket.put(key, value, options),
        head: (key) => gate(() => publicBucket.head(key)),
        delete: (key) => {
          deleteStarted = true;
          return gate(() => publicBucket.delete(key)).finally(() => {
            deleteStarted = false;
          });
        },
      },
      draftBucket,
      copies: {
        ...tracker.store,
        beginSweep: (limit) => gate(() => tracker.store.beginSweep(limit)),
        finishSweep: (results) => gate(() => tracker.store.finishSweep(results)),
      },
      readArticles: () => gate(() => readSweepArticles(github)),
      now,
    });
  await sweep.run(() => {
    void runSweep(sweep.gate).finally(sweep.finish);
  });

  // Replays the given choices, then always takes the first option, and reports
  // how many options each step had so the caller can enumerate the rest.
  const optionCounts: number[] = [];
  const steps: string[] = [];
  let paused = false;
  while (!publish.finished || !sweep.finished) {
    const options: Array<ActorName | "pause"> = (["publish", "sweep"] as const).filter(
      (name) => !actors[name].finished,
    );
    // ADR-108 assumes a delete that has started lands within SWEEP_DELETE_MARGIN_MS,
    // so time does not jump while one is in flight.
    if (!paused && !deleteStarted) {
      options.push("pause");
    }
    const choice = options[choices[steps.length] ?? 0];
    if (!choice) {
      throw new Error("The run is not deterministic.");
    }
    optionCounts.push(options.length);
    steps.push(choice);

    if (choice === "pause") {
      paused = true;
      clock += pauseMs;
    } else {
      await actors[choice].step();
    }

    const imageInUse = github.fileAt(MAIN, ARTICLE)?.includes(KEY) ?? false;
    if (imageInUse && !publicBucket.objects.has(KEY)) {
      throw new Error(`An image in use was deleted: ${steps.join(" → ")}`);
    }
    if (publicBucket.objects.has(KEY) && tracker.rows().length === 0) {
      throw new Error(`A copy is no longer tracked: ${steps.join(" → ")}`);
    }
  }

  // Whatever the order was, later daily sweeps settle on the right answer.
  for (let day = 0; day < 3; day += 1) {
    clock += DAY;
    await runSweep((call) => call());
  }
  expect(publicBucket.objects.has(KEY), steps.join(" → ")).toBe(published);

  return { optionCounts, published };
}

async function playEverySchedule(start: Start, pauseMs: number) {
  const outcomes = { published: 0, refused: 0 };
  let choices: number[] | undefined = [];
  while (choices) {
    const { optionCounts, published } = await playSchedule(start, choices, pauseMs);
    outcomes[published ? "published" : "refused"] += 1;

    const played = optionCounts.map((_, i) => choices?.[i] ?? 0);
    const last = played.findLastIndex((choice, i) => choice + 1 < (optionCounts[i] ?? 0));
    choices = last < 0 ? undefined : [...played.slice(0, last), (played[last] ?? 0) + 1];
  }
  return outcomes;
}

describe("publishing while the sweep runs (ADR-108)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const start of ["unused copy is due", "nothing copied yet"] as const) {
    for (const [label, pauseMs] of [
      ["6 minutes", 6 * MINUTE],
      ["11 minutes", 11 * MINUTE],
      ["a day", DAY],
    ] as const) {
      it(`never loses an image in use, in any order: ${start}, ${label} pause`, async () => {
        const outcomes = await playEverySchedule(start, pauseMs);

        // Both endings must occur, or the schedules never reached the race.
        expect(outcomes.published).toBeGreaterThan(0);
        if (start === "unused copy is due" || pauseMs > 10 * MINUTE) {
          expect(outcomes.refused).toBeGreaterThan(0);
        }
      }, 60_000);
    }
  }
});
