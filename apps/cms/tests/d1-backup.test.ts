import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { backUpDrafts } from "@/server/d1/backup";
import { BACKUP_REF, type BackupManifest } from "@/server/d1/backup-format";
import type { DraftsDatabase, StoreMode } from "@/server/d1/database";
import { createD1DraftStore } from "@/server/d1/draft-store";
import { readBackup, restoreBackup } from "../scripts/d1-migration/restore-backup";
import { useTestD1 } from "./d1-database";
import { FakeGitHub } from "./fake-github";

const d1 = useTestD1();
const MAIN_ONLY = "blog/published.md";

let github: FakeGitHub;
let workDir: string;

beforeEach(() => {
  github = new FakeGitHub({ [MAIN_ONLY]: "published" });
  workDir = mkdtempSync(join(tmpdir(), "d1-backup-test-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function store() {
  return createD1DraftStore(github, d1.db);
}

async function openDraft(id: string, text: string, actor: "web" | "cli" = "web") {
  await store().open(id, { mainOid: "unused", text: undefined }, { subject: "s", actor, text });
}

async function saveDraft(id: string, text: string, restoredFrom?: string) {
  const draft = (await store().readAll()).find((record) => record.id === id)!;
  await store().save(draft, { subject: "s", actor: "cli", text, restoredFrom });
}

async function discardDraft(id: string) {
  const draft = (await store().readAll()).find((record) => record.id === id)!;
  await store().discard(draft);
}

async function readTables() {
  const [drafts, versions] = await d1.db.batch([
    d1.db.prepare("SELECT * FROM drafts ORDER BY article_id"),
    d1.db.prepare("SELECT * FROM versions ORDER BY seq"),
  ]);
  return { drafts: drafts!.results, versions: versions!.results };
}

function checkOutBackup(): string {
  const dir = mkdtempSync(join(workDir, "checkout-"));
  const commit = github.commits.get(github.refs.get(BACKUP_REF) ?? "");
  for (const [path, text] of commit?.files ?? []) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function backedUpManifest(): BackupManifest {
  return JSON.parse(github.fileAt(BACKUP_REF, "manifest.json") ?? "null") as BackupManifest;
}

async function restoreIntoEmptyD1(dir = checkOutBackup()) {
  await d1.reset();
  await d1.setMode("github");
  await restoreBackup(d1.db, readBackup(dir), { allowPartial: false });
}

/** Fails the test if anything at all is asked of GitHub. */
function unreachableGitHub(): FakeGitHub {
  return new Proxy(github, {
    get(_target, property) {
      throw new Error(`GitHub was contacted: ${String(property)}`);
    },
  });
}

function runBeforeTextsAreRead(hook: () => Promise<void>): DraftsDatabase {
  return {
    batch: (statements) => d1.db.batch(statements),
    prepare(query) {
      const statement = d1.db.prepare(query);
      if (!query.includes("json_each")) {
        return statement;
      }
      return {
        ...statement,
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            bind: (...rest) => bound.bind(...rest),
            first: () => bound.first(),
            run: () => bound.run(),
            async all<T>() {
              await hook();
              return bound.all<T>();
            },
          };
        },
      };
    },
  };
}

describe("backing up D1 drafts to GitHub", () => {
  it("restores every draft and version, including one close to 500 KB, from the backup alone", async () => {
    const nearLimit = `---\ntitle: 大きい記事\n---\n${"あ".repeat(166_000)}`;
    expect(Buffer.byteLength(nearLimit)).toBeGreaterThan(498_000);

    await openDraft("blog/large.md", nearLimit);
    await openDraft("blog/日本語 100%.md", "---\r\ntitle: [broken\r\n---\r\n\ufeff末尾に改行なし");
    await saveDraft("blog/日本語 100%.md", "二版目 \u0000 😀\r\n", "a".repeat(40));
    await openDraft("product/empty.md", "", "cli");
    await openDraft("blog/closed.md", "閉じた下書き");
    await saveDraft("blog/closed.md", `${nearLimit}\n`);
    await discardDraft("blog/closed.md");
    await openDraft("blog/closed.md", "作り直した下書き");
    await openDraft("blog/escapes.md", 'console.log("a\\nb")\r\n\0');
    const original = await readTables();
    expect(original.drafts).toHaveLength(5);
    expect(original.versions).toHaveLength(8);

    const summary = await backUpDrafts(github, d1.db);
    await restoreIntoEmptyD1();

    expect(summary).toEqual({ drafts: 5, versions: 8, added: 8, pending: 0 });
    expect(await readTables()).toEqual(original);
  });

  it("adds only what changed since the last backup, and still restores everything", async () => {
    await openDraft("blog/a.md", "v1");
    await openDraft("blog/b.md", "b1");
    await backUpDrafts(github, d1.db);
    const firstBackup = github.refs.get(BACKUP_REF)!;

    await saveDraft("blog/a.md", "v2");
    await discardDraft("blog/b.md");
    const original = await readTables();
    const summary = await backUpDrafts(github, d1.db);

    expect(summary).toEqual({ drafts: 1, versions: 3, added: 1, pending: 0 });
    expect(await github.containsCommit(github.refs.get(BACKUP_REF)!, firstBackup)).toBe(true);
    await restoreIntoEmptyD1();
    expect(await readTables()).toEqual(original);
  });

  it("leaves main, drafts, and history refs alone", async () => {
    github.refs.set("refs/heads/draft/blog/old.md", "draft-oid");
    github.refs.set("refs/history/blog/old.md/x", "history-oid");
    const before = new Map(github.refs);
    await openDraft("blog/a.md", "v1");

    await backUpDrafts(github, d1.db);

    const after = new Map(github.refs);
    expect(after.delete(BACKUP_REF)).toBe(true);
    expect(after).toEqual(before);
  });

  it.each<StoreMode>(["github", "frozen"])(
    "sends nothing to GitHub while mode is %s",
    async (mode) => {
      await openDraft("blog/a.md", "v1");
      await d1.setMode(mode);

      expect(await backUpDrafts(unreachableGitHub(), d1.db)).toBeNull();
    },
  );

  it("sends no text when drafts are frozen while the backup is reading", async () => {
    await openDraft("blog/a.md", "v1");
    const db = runBeforeTextsAreRead(() => d1.setMode("frozen"));

    await expect(backUpDrafts(github, db)).rejects.toThrow("left D1");

    expect(github.createdCommits).toBe(0);
    expect(github.refs.has(BACKUP_REF)).toBe(false);
  });

  it("does not move the branch when drafts are frozen just before the update", async () => {
    await openDraft("blog/a.md", "v1");
    const updateRefs = github.updateRefs.bind(github);
    github.updateRefs = async (updates, beforeSend) => {
      await d1.setMode("frozen");
      return updateRefs(updates, beforeSend);
    };

    await expect(backUpDrafts(github, d1.db)).rejects.toThrow("left D1");

    expect(github.refs.has(BACKUP_REF)).toBe(false);
  });

  it("describes one moment even when saves land during the backup", async () => {
    await openDraft("blog/a.md", "v1");
    await openDraft("blog/b.md", "b1");
    const atSnapshot = await readTables();
    const db = runBeforeTextsAreRead(async () => {
      await saveDraft("blog/a.md", "v2");
      await discardDraft("blog/b.md");
      await openDraft("blog/c.md", "c1");
    });

    await backUpDrafts(github, db);

    await restoreIntoEmptyD1();
    expect(await readTables()).toEqual(atSnapshot);
  });

  it("drops a draft that was undone during the backup without saving the row that took its place", async () => {
    await openDraft("blog/a.md", "v1");
    await openDraft("blog/undone.md", "stale");
    const undone = (await store().readAll()).find((draft) => draft.id === "blog/undone.md")!;
    const db = runBeforeTextsAreRead(async () => {
      await store().undoOpen(undone.id, undone.revision);
      await openDraft("blog/other.md", "reuses the freed seq");
    });

    const summary = await backUpDrafts(github, db);

    expect(summary).toEqual({ drafts: 1, versions: 1, added: 1, pending: 2 });
    expect(backedUpManifest().drafts.map((draft) => draft.article_id)).toEqual(["blog/a.md"]);
  });

  it("keeps the text of a draft whose version does not hold the same text", async () => {
    await openDraft("blog/a.md", "v1");
    await openDraft("blog/b.md", "b1");
    await d1.db.batch([
      d1.db.prepare("UPDATE drafts SET text = 'differs' WHERE article_id = 'blog/a.md'"),
      d1.db.prepare("DELETE FROM versions WHERE article_id = 'blog/b.md'"),
    ]);
    const original = await readTables();

    await backUpDrafts(github, d1.db);

    await restoreIntoEmptyD1();
    expect(await readTables()).toEqual(original);
  });

  it("backs up and restores an autosaved draft that is not yet in versions", async () => {
    let current = new Date("2027-01-02T10:00:00.000Z");
    const clocked = createD1DraftStore(github, d1.db, { now: () => new Date(current) });
    await clocked.open(
      "blog/autosaved.md",
      { mainOid: "unused", text: undefined },
      { subject: "s", actor: "web", text: "v0" },
    );
    const [draft] = await clocked.readAll();
    current = new Date("2027-01-02T10:00:10.000Z");
    await clocked.save(draft!, {
      subject: "s",
      actor: "web",
      text: "unsaved autosave text 日本語",
      autosave: true,
    });
    const original = await readTables();
    expect(original.versions).toHaveLength(1);

    const summary = await backUpDrafts(github, d1.db);
    expect(summary).toEqual({ drafts: 1, versions: 1, added: 1, pending: 0 });
    expect(backedUpManifest().drafts[0]?.text).toBe("unsaved autosave text 日本語");

    await restoreIntoEmptyD1();
    expect(await readTables()).toEqual(original);
  });

  it("saves current drafts first when there is too much for one day, and the rest later", async () => {
    await openDraft("blog/history.md", "start");
    const insert = d1.db.prepare(
      `INSERT INTO versions (id, article_id, lifecycle_id, text, actor, created_at)
SELECT ?, 'blog/history.md', lifecycle_id, ?, 'web', updated_at FROM drafts WHERE article_id = 'blog/history.md'`,
    );
    for (let index = 0; index < 40; index += 1) {
      await insert
        .bind(index.toString(16).padStart(40, "0"), `${index}`.padEnd(499_000, "x"))
        .run();
    }
    await openDraft("blog/newest.md", "must not wait");
    const original = await readTables();

    const first = await backUpDrafts(github, d1.db);
    expect(first?.pending).toBeGreaterThan(0);
    expect(first?.drafts).toBe(2);
    expect(github.createdCommits).toBeLessThanOrEqual(10);

    const second = await backUpDrafts(github, d1.db);
    expect(second).toMatchObject({ drafts: 2, versions: 42, pending: 0 });
    await restoreIntoEmptyD1();
    expect(await readTables()).toEqual(original);
  }, 30_000);

  it("does not overwrite a branch whose manifest cannot be read", async () => {
    await openDraft("blog/a.md", "v1");
    const foreign = await github.createCommit({
      parentOid: null,
      message: "someone else",
      files: [{ path: "manifest.json", text: "{" }],
    });
    github.refs.set(BACKUP_REF, foreign);

    await expect(backUpDrafts(github, d1.db)).rejects.toThrow("missing or unreadable");

    expect(github.refs.get(BACKUP_REF)).toBe(foreign);
  });
});

describe("restoring a backup", () => {
  it("refuses a database that already has drafts, and one in use", async () => {
    await openDraft("blog/a.md", "v1");
    await backUpDrafts(github, d1.db);
    const backup = readBackup(checkOutBackup());
    const original = await readTables();

    await expect(restoreBackup(d1.db, backup, { allowPartial: false })).rejects.toThrow("modeがd1");
    await d1.setMode("frozen");
    await expect(restoreBackup(d1.db, backup, { allowPartial: false })).rejects.toThrow(
      "空ではありません",
    );

    expect(await readTables()).toEqual(original);
  });

  it("refuses a partial backup by default, leaving D1 empty", async () => {
    await openDraft("blog/a.md", "v1");
    await openDraft("blog/undone.md", "stale");
    const undone = (await store().readAll()).find((draft) => draft.id === "blog/undone.md")!;
    const db = runBeforeTextsAreRead(async () => {
      await store().undoOpen(undone.id, undone.revision);
    });
    const summary = await backUpDrafts(github, db);
    expect(summary?.pending).toBe(2);
    const backup = readBackup(checkOutBackup());
    await d1.reset();
    await d1.setMode("github");

    await expect(restoreBackup(d1.db, backup, { allowPartial: false })).rejects.toThrow(
      "バックアップに入っていない下書きか版が2件あります。入っている分だけを戻すには --allow-partial を付けてください。何も変更していません。",
    );

    expect(await readTables()).toEqual({ drafts: [], versions: [] });
  });

  it("restores what a partial backup holds when allowed", async () => {
    await openDraft("blog/a.md", "v1");
    await openDraft("blog/undone.md", "stale");
    const undone = (await store().readAll()).find((draft) => draft.id === "blog/undone.md")!;
    const db = runBeforeTextsAreRead(async () => {
      await store().undoOpen(undone.id, undone.revision);
    });
    const summary = await backUpDrafts(github, db);
    expect(summary?.pending).toBe(2);
    const expected = await readTables();
    const backup = readBackup(checkOutBackup());
    await d1.reset();
    await d1.setMode("github");

    await restoreBackup(d1.db, backup, { allowPartial: true });

    expect(await readTables()).toEqual(expected);
  });

  it("stops when mode becomes d1 during the restore", async () => {
    await openDraft("blog/a.md", "v1");
    await backUpDrafts(github, d1.db);
    const backup = readBackup(checkOutBackup());
    await d1.reset();
    await d1.setMode("github");
    const db: DraftsDatabase = {
      prepare: (query) => d1.db.prepare(query),
      async batch(statements) {
        await d1.setMode("d1");
        return d1.db.batch(statements);
      },
    };

    await expect(restoreBackup(db, backup, { allowPartial: false })).rejects.toThrow(
      "復元の途中でmodeが変わったか、書き込めなかったため止めました。このデータベースは使わないでください。",
    );

    expect(await readTables()).toEqual({ drafts: [], versions: [] });
  });

  it("refuses a text that changed after it was backed up", async () => {
    await openDraft("blog/a.md", "line\r\n");
    await backUpDrafts(github, d1.db);
    const dir = checkOutBackup();
    const [version] = backedUpManifest().versions;
    writeFileSync(join(dir, "versions/blog/a.md", `${version!.id}.md`), "line\n");

    expect(() => readBackup(dir)).toThrow("変わっています");
  });

  it("refuses a manifest whose version id is not a commit hash", async () => {
    await openDraft("blog/a.md", "v1");
    await backUpDrafts(github, d1.db);
    const dir = checkOutBackup();
    const manifest = backedUpManifest();
    manifest.versions[0]!.id = "../../x";
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));

    expect(() => readBackup(dir)).toThrow("読み取れませんでした");
  });
});
