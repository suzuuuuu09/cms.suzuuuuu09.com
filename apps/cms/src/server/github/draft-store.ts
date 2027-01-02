import {
  type ArticleSyncState,
  type CmsActorType,
  type LifecycleSummary,
  validateArticleId,
  type VersionSummary,
} from "@cms/api-contract/schemas";
import { revisionConflict, versionNotFound } from "../articles";
import {
  type DraftDeleteInput,
  type DraftEdit,
  type DraftPublishInput,
  type DraftRecord,
  draftRevision,
  DRAFT_REVISION_PREFIX,
  type DraftStore,
  MAIN_REF,
  type MainRead,
  type VersionRecord,
} from "../draft-store";
import {
  type CommitInfo,
  type FileAtCommit,
  GitHubError,
  type GitHubGateway,
  type RefUpdate,
} from "./gateway";
import {
  createLifecycleId,
  decodeArticleIdFromRef,
  draftRefName,
  HISTORY_REF_PREFIX,
  historyRefName,
  historyRefPrefix,
  isLifecycleId,
  LIFECYCLE_TRAILER,
  lifecycleCommitMessage,
  lifecycleIdOf,
  lifecycleStartedAt,
  parseHistoryRefName,
  RESTORED_FROM_TRAILER,
  trailerOf,
  ZERO_OID,
} from "./ref-names";

const ACTOR_TRAILER = "CMS-Actor";
const DRAFT_REF_PREFIX = "refs/heads/draft/";
const RETRY_DELAYS_MS = [1000, 2000];

export interface GitHubDraftStoreOptions {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  assertWritable?: () => Promise<void>;
}

export function actorOf(commitMessage: string): CmsActorType {
  const match = new RegExp(`^${ACTOR_TRAILER}: (web|cli)$`, "m").exec(commitMessage);
  return match?.[1] === "cli" ? "cli" : "web";
}

export function contentCommitMessage(
  { subject, actor, restoredFrom }: Pick<DraftEdit, "subject" | "actor" | "restoredFrom">,
  lifecycleId: string | null,
) {
  const trailers = [`${ACTOR_TRAILER}: ${actor}`];
  if (lifecycleId !== null) {
    trailers.push(`${LIFECYCLE_TRAILER}: ${lifecycleId}`);
  }
  if (restoredFrom !== undefined) {
    trailers.push(`${RESTORED_FROM_TRAILER}: ${restoredFrom}`);
  }
  return `${subject}\n\n${trailers.join("\n")}\n`;
}

function versionOf(commit: Pick<CommitInfo, "oid" | "committedDate" | "message">): VersionSummary {
  return {
    commit: commit.oid,
    committedDate: commit.committedDate,
    actor: actorOf(commit.message),
    restoredFrom: trailerOf(commit.message, RESTORED_FROM_TRAILER),
  };
}

function headOidOf(revision: string): string {
  return revision.startsWith(DRAFT_REVISION_PREFIX)
    ? revision.slice(DRAFT_REVISION_PREFIX.length)
    : revision;
}

function draftRecordFromRead(id: string, read: FileAtCommit): DraftRecord | null {
  if (!read.file) {
    return null;
  }

  return {
    id,
    text: read.file.text,
    revision: draftRevision(read.commitOid),
    lifecycleId: lifecycleIdOf(read.message),
    updatedAt: read.committedDate,
    updatedBy: actorOf(read.message),
  };
}

/** ADR-055: after any failure, re-read the refs instead of trusting the error. */
export async function applyRefUpdates(
  gateway: GitHubGateway,
  id: string,
  firstUpdates: RefUpdate[],
  options: {
    sleep?: (ms: number) => Promise<void>;
    beforeSend?: () => Promise<void>;
    prepareResend?: () => Promise<RefUpdate[]>;
  } = {},
): Promise<void> {
  const {
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    beforeSend,
    prepareResend,
  } = options;

  let updates = firstUpdates;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await gateway.updateRefs(updates, beforeSend);
      return;
    } catch (error) {
      if (!(error instanceof GitHubError) || error.kind === "misconfigured") {
        throw error;
      }

      const current = await Promise.all(
        updates.map(async (update) => (await gateway.readRef(update.name)) ?? ZERO_OID),
      );
      if (updates.every((update, i) => current[i] === update.afterOid)) {
        return;
      }
      if (!updates.every((update, i) => current[i] === update.beforeOid)) {
        throw revisionConflict(id);
      }

      const delay = RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        throw new GitHubError("unavailable", error.message, error.retryAfterSeconds);
      }
      await sleep(delay);
      updates = (await prepareResend?.()) ?? updates;
    }
  }
}

export function createGitHubDraftStore(
  gateway: GitHubGateway,
  options: GitHubDraftStoreOptions = {},
): DraftStore {
  const {
    now = () => new Date(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    assertWritable,
  } = options;

  async function applyUpdates(
    id: string,
    firstUpdates: RefUpdate[],
    prepareResend?: () => Promise<RefUpdate[]>,
  ) {
    return applyRefUpdates(gateway, id, firstUpdates, {
      sleep,
      beforeSend: assertWritable,
      prepareResend,
    });
  }

  async function startDraft(id: string, mainOid: string, edit: DraftEdit) {
    const lifecycleId = createLifecycleId(now());
    const lifecycleOid = await gateway.createCommit({
      parentOid: mainOid,
      message: lifecycleCommitMessage(id, lifecycleId),
      files: [],
    });
    return gateway.createCommit({
      parentOid: lifecycleOid,
      message: contentCommitMessage(edit, lifecycleId),
      files: [{ path: id, text: edit.text }],
    });
  }

  async function ensureLifecycle(
    id: string,
    { headOid, lifecycleId }: { headOid: string; lifecycleId: string | null },
  ) {
    if (lifecycleId !== null) {
      return { headOid, lifecycleId };
    }
    const created = createLifecycleId(now());
    const markerOid = await gateway.createCommit({
      parentOid: headOid,
      message: lifecycleCommitMessage(id, created),
      files: [],
    });
    return { headOid: markerOid, lifecycleId: created };
  }

  async function lifecycleCommits(headOid: string): Promise<CommitInfo[]> {
    const loaded = new Map<string, CommitInfo>();
    const chain: CommitInfo[] = [];
    let page = 1;
    let exhausted = false;
    let lifecycleId: string | null = null;

    for (let oid: string | undefined = headOid; oid !== undefined;) {
      const commit = loaded.get(oid);
      if (!commit) {
        if (exhausted) {
          break;
        }
        // REST orders by date, so a parent can sit on any later page.
        const commits = await gateway.listCommits(headOid, page);
        page += 1;
        exhausted = commits.length === 0;
        for (const item of commits) {
          loaded.set(item.oid, item);
        }
        continue;
      }

      const commitLifecycle = lifecycleIdOf(commit.message);
      if (chain.length === 0) {
        lifecycleId = commitLifecycle;
      } else if (commitLifecycle !== lifecycleId) {
        break;
      }
      chain.push(commit);
      oid = lifecycleId === null ? undefined : commit.parentOids[0];
    }

    return chain;
  }

  return {
    assertArticleSize() {},

    async readAll(): Promise<DraftRecord[]> {
      const draftRefs = await gateway.listRefs(DRAFT_REF_PREFIX);
      const drafts = draftRefs
        .map((ref) => ({
          id: decodeArticleIdFromRef(ref.name.slice(DRAFT_REF_PREFIX.length)),
          ...ref,
        }))
        .filter((ref) => validateArticleId(ref.id).ok);
      const reads = await gateway.readFiles(
        drafts.map((ref) => ({ commitOid: ref.oid, path: ref.id })),
      );

      const records: DraftRecord[] = [];
      drafts.forEach((ref, index) => {
        const read = reads[index];
        const record = read ? draftRecordFromRead(ref.id, read) : null;
        if (record) {
          records.push(record);
        }
      });
      return records;
    },

    async readWithMain(id: string): Promise<{ draft: DraftRecord | null; main: MainRead }> {
      const [draftOid, mainOid] = await Promise.all([
        gateway.readRef(draftRefName(id)),
        gateway.readRef(MAIN_REF),
      ]);
      if (!mainOid) {
        throw new GitHubError("misconfigured", "The content repository has no main branch.");
      }

      const requests = [{ commitOid: mainOid, path: id }];
      if (draftOid) {
        requests.push({ commitOid: draftOid, path: id });
      }
      const [mainRead, draftRead] = await gateway.readFiles(requests);

      return {
        draft: draftRead ? draftRecordFromRead(id, draftRead) : null,
        main: { mainOid, read: mainRead },
      };
    },

    async readSyncState(): Promise<ArticleSyncState> {
      const { mainOid, draftRefs } = await gateway.readSyncState();
      const drafts: Record<string, string> = {};
      for (const ref of draftRefs) {
        if (!ref.name.startsWith(DRAFT_REF_PREFIX)) {
          continue;
        }
        const id = decodeArticleIdFromRef(ref.name.slice(DRAFT_REF_PREFIX.length));
        if (validateArticleId(id).ok) {
          drafts[id] = draftRevision(ref.oid);
        }
      }
      return { mainVersion: mainOid, drafts };
    },

    async open(
      id: string,
      base: { mainOid: string; text: string | undefined },
      edit: DraftEdit,
    ): Promise<string> {
      const name = draftRefName(id);
      let headOid = "";
      const prepareUpdates = async () => {
        headOid = await startDraft(id, base.mainOid, edit);
        return [{ name, beforeOid: ZERO_OID, afterOid: headOid }];
      };

      await applyUpdates(id, await prepareUpdates(), prepareUpdates);
      return draftRevision(headOid);
    },

    async undoOpen(id: string, revision: string): Promise<void> {
      await applyUpdates(id, [
        { name: draftRefName(id), beforeOid: headOidOf(revision), afterOid: ZERO_OID },
      ]);
    },

    async save(draft: DraftRecord, edit: DraftEdit): Promise<string> {
      const currentHeadOid = headOidOf(draft.revision);
      const parent =
        edit.restoredFrom === undefined
          ? { headOid: currentHeadOid, lifecycleId: draft.lifecycleId }
          : await ensureLifecycle(draft.id, {
              headOid: currentHeadOid,
              lifecycleId: draft.lifecycleId,
            });
      const headOid = await gateway.createCommit({
        parentOid: parent.headOid,
        message: contentCommitMessage(edit, parent.lifecycleId),
        files: [{ path: draft.id, text: edit.text }],
      });

      await applyUpdates(draft.id, [
        { name: draftRefName(draft.id), beforeOid: currentHeadOid, afterOid: headOid },
      ]);
      return draftRevision(headOid);
    },

    async discard(draft: DraftRecord): Promise<string> {
      const headOid = headOidOf(draft.revision);
      const { headOid: historyOid, lifecycleId } = await ensureLifecycle(draft.id, {
        headOid,
        lifecycleId: draft.lifecycleId,
      });

      await applyUpdates(draft.id, [
        {
          name: historyRefName(draft.id, lifecycleId),
          beforeOid: ZERO_OID,
          afterOid: historyOid,
        },
        { name: draftRefName(draft.id), beforeOid: headOid, afterOid: ZERO_OID },
      ]);
      return lifecycleId;
    },

    async readRemoved(existingIds: ReadonlySet<string>): Promise<DraftRecord[]> {
      const historyRefs = await gateway.listRefs(HISTORY_REF_PREFIX);

      const latest = new Map<string, { lifecycleId: string; oid: string }>();
      for (const ref of historyRefs) {
        const parsed = parseHistoryRefName(ref.name);
        if (
          !parsed ||
          existingIds.has(parsed.articleId) ||
          !validateArticleId(parsed.articleId).ok
        ) {
          continue;
        }
        const seen = latest.get(parsed.articleId);
        if (!seen || seen.lifecycleId < parsed.lifecycleId) {
          latest.set(parsed.articleId, { lifecycleId: parsed.lifecycleId, oid: ref.oid });
        }
      }

      const ids = [...latest.keys()];
      // shortcut: one query for every removed article; measured at PoC scale only (ADR-061).
      const reads = await gateway.readFiles(
        ids.map((id) => ({ commitOid: latest.get(id)?.oid ?? "", path: id })),
      );

      return ids.map((id, index) => {
        const read = reads[index];
        if (!read) {
          throw new GitHubError("unavailable", "A history head could not be read.");
        }
        return {
          id,
          text: read.file?.text ?? "",
          revision: `v1:h:${read.commitOid}`,
          lifecycleId: latest.get(id)?.lifecycleId ?? null,
          updatedAt: read.committedDate,
          updatedBy: actorOf(read.message),
        };
      });
    },

    async listHistory(id: string): Promise<LifecycleSummary[]> {
      const [draftOid, historyRefs] = await Promise.all([
        gateway.readRef(draftRefName(id)),
        gateway.listRefs(historyRefPrefix(id)),
      ]);

      const discarded = historyRefs
        .map((ref) => parseHistoryRefName(ref.name)?.lifecycleId)
        .filter((lifecycleId) => lifecycleId !== undefined)
        .sort()
        .reverse()
        .map((lifecycleId): LifecycleSummary => ({
          lifecycleId,
          state: "discarded",
          startedAt: lifecycleStartedAt(lifecycleId),
        }));
      if (!draftOid) {
        return discarded;
      }

      const [head] = await gateway.readFiles([{ commitOid: draftOid, path: id }]);
      const lifecycleId = head ? lifecycleIdOf(head.message) : null;
      return [
        {
          lifecycleId,
          state: "editing",
          startedAt: lifecycleId === null ? null : lifecycleStartedAt(lifecycleId),
        },
        ...discarded,
      ];
    },

    async listVersions(id: string, lifecycleId: string | undefined): Promise<VersionSummary[]> {
      if (lifecycleId !== undefined && !isLifecycleId(lifecycleId)) {
        throw versionNotFound(id);
      }
      const headOid = await gateway.readRef(
        lifecycleId === undefined ? draftRefName(id) : historyRefName(id, lifecycleId),
      );
      if (!headOid) {
        throw versionNotFound(id);
      }

      const commits = await lifecycleCommits(headOid);
      const oldest = commits.at(-1);
      if (oldest) {
        const [read] = await gateway.readFiles([{ commitOid: oldest.oid, path: id }]);
        if (!read?.file) {
          commits.pop();
        }
      }
      return commits.map(versionOf);
    },

    async readVersion(id: string, commit: string): Promise<VersionRecord> {
      // shortcut: any commit holding the file is served, not only this article's lifecycles;
      // it is the same repository and Web only. Check membership if the CLI ever reads history.
      const [read] = await gateway.readFiles([{ commitOid: commit, path: id }]);
      if (!read?.file) {
        throw versionNotFound(id);
      }
      return {
        ...versionOf({ oid: read.commitOid, ...read }),
        text: read.file.text,
      };
    },

    async publish(input: DraftPublishInput): Promise<string> {
      let lifecycleId: string | null = null;
      let historyOid: string | undefined;
      const draftHeadOid = input.draft ? headOidOf(input.draft.revision) : undefined;
      if (input.draft && draftHeadOid !== undefined) {
        const ensured = await ensureLifecycle(input.id, {
          headOid: draftHeadOid,
          lifecycleId: input.draft.lifecycleId,
        });
        lifecycleId = ensured.lifecycleId;
        historyOid = ensured.headOid;
      }

      const publishOid = await gateway.createCommit({
        parentOid: input.mainOid,
        message: contentCommitMessage({ subject: input.subject, actor: input.actor }, lifecycleId),
        files: [{ path: input.id, text: input.text }],
      });

      const updates: RefUpdate[] = [
        { name: MAIN_REF, beforeOid: input.mainOid, afterOid: publishOid },
      ];
      if (draftHeadOid !== undefined && historyOid !== undefined && lifecycleId !== null) {
        updates.push(
          {
            name: historyRefName(input.id, lifecycleId),
            beforeOid: ZERO_OID,
            afterOid: historyOid,
          },
          { name: draftRefName(input.id), beforeOid: draftHeadOid, afterOid: ZERO_OID },
        );
      }
      input.assertStillProtected();
      await applyUpdates(input.id, updates);

      return publishOid;
    },

    async deleteFromMain(input: DraftDeleteInput): Promise<string> {
      const ensured = input.draft
        ? await ensureLifecycle(input.id, {
            headOid: headOidOf(input.draft.revision),
            lifecycleId: input.draft.lifecycleId,
          })
        : await ensureLifecycle(input.id, { headOid: input.mainOid, lifecycleId: null });

      const commitOid = await gateway.createCommit({
        parentOid: input.mainOid,
        message: contentCommitMessage({ subject: input.subject, actor: input.actor }, null),
        files: [{ path: input.id, text: null }],
      });

      const updates: RefUpdate[] = [
        { name: MAIN_REF, beforeOid: input.mainOid, afterOid: commitOid },
        {
          name: historyRefName(input.id, ensured.lifecycleId),
          beforeOid: ZERO_OID,
          afterOid: ensured.headOid,
        },
      ];
      if (input.draft) {
        updates.push({
          name: draftRefName(input.id),
          beforeOid: headOidOf(input.draft.revision),
          afterOid: ZERO_OID,
        });
      }
      await applyUpdates(input.id, updates);

      return commitOid;
    },

    async updateMain(id: string, mainOid: string, commitOid: string): Promise<void> {
      await applyUpdates(id, [{ name: MAIN_REF, beforeOid: mainOid, afterOid: commitOid }]);
    },
  };
}
