import { type ArticleType, checkDraftFrontmatter } from "@cms/api-contract/schemas";
import { createStore, del, get, set, type UseStore } from "idb-keyval";
import { diff3Merge, diffComm } from "node-diff3";
import {
  type ArticleContent,
  differsFromRemote,
  type RemoteArticle,
  type ResumedArticle,
} from "@/lib/unsynced-changes";

export interface MergeInput {
  articleType: ArticleType;
  base: ArticleContent | undefined;
  local: ArticleContent;
  remote: ArticleContent;
  isPublishedOnMain?: boolean;
}

export interface ConflictHunk {
  kind: "conflict";
  local: string;
  base: string;
  remote: string;
}

export type MergeRegion = { kind: "ok"; text: string } | ConflictHunk;

export type ConflictReason = "hunks" | "invalid-frontmatter" | "missing-base";

export interface MergeConflict {
  kind: "conflict";
  reason: ConflictReason;
  body: MergeRegion[];
  frontmatter: MergeRegion[];
}

export type MergeOutcome = { kind: "merged"; content: ArticleContent } | MergeConflict;

export type HunkChoice = "local" | "remote" | "both" | { manual: string };

function splitLines(text: string): string[] {
  return text.split(/(?<=\n)/);
}

export function diffHunks(before: string, after: string): Array<{ before: string; after: string }> {
  return diffComm(splitLines(before), splitLines(after)).flatMap((region) =>
    "common" in region ? [] : [{ before: region.buffer1.join(""), after: region.buffer2.join("") }],
  );
}

function mergeText(base: string, local: string, remote: string): MergeRegion[] {
  const regions: MergeRegion[] = [];

  for (const region of diff3Merge(splitLines(local), splitLines(base), splitLines(remote))) {
    if (region.ok) {
      const previous = regions.at(-1);
      if (previous?.kind === "ok") {
        previous.text += region.ok.join("");
      } else {
        regions.push({ kind: "ok", text: region.ok.join("") });
      }
      continue;
    }

    const { a, o, b } = region.conflict;
    regions.push({ kind: "conflict", local: a.join(""), base: o.join(""), remote: b.join("") });
  }

  return regions;
}

function wholeTextRegions(base: string, local: string, remote: string): MergeRegion[] {
  if (local === remote) {
    return [{ kind: "ok", text: local }];
  }
  return [{ kind: "conflict", local, base, remote }];
}

function hasConflict(regions: MergeRegion[]): boolean {
  return regions.some((region) => region.kind === "conflict");
}

function joinCleanRegions(regions: MergeRegion[]): string {
  return regions.map((region) => (region.kind === "ok" ? region.text : "")).join("");
}

export function mergeArticle({
  articleType,
  base,
  local,
  remote,
  isPublishedOnMain,
}: MergeInput): MergeOutcome {
  if (local.body === remote.body && local.frontmatterRaw === remote.frontmatterRaw) {
    return { kind: "merged", content: local };
  }

  if (!base) {
    return {
      kind: "conflict",
      reason: "missing-base",
      body: wholeTextRegions("", local.body, remote.body),
      frontmatter: wholeTextRegions("", local.frontmatterRaw, remote.frontmatterRaw),
    };
  }

  const body = mergeText(base.body, local.body, remote.body);
  let frontmatter = mergeText(base.frontmatterRaw, local.frontmatterRaw, remote.frontmatterRaw);

  const frontmatterMergedInvalid =
    !hasConflict(frontmatter) &&
    checkDraftFrontmatter(
      articleType,
      joinCleanRegions(frontmatter),
      remote.frontmatterRaw,
      isPublishedOnMain,
    ).length > 0;
  if (frontmatterMergedInvalid) {
    frontmatter = [
      {
        kind: "conflict",
        local: local.frontmatterRaw,
        base: base.frontmatterRaw,
        remote: remote.frontmatterRaw,
      },
    ];
  }

  if (hasConflict(body) || hasConflict(frontmatter)) {
    const reason = frontmatterMergedInvalid && !hasConflict(body) ? "invalid-frontmatter" : "hunks";
    return { kind: "conflict", reason, body, frontmatter };
  }

  return {
    kind: "merged",
    content: { body: joinCleanRegions(body), frontmatterRaw: joinCleanRegions(frontmatter) },
  };
}

function joinBoth(local: string, remote: string): string {
  if (local === "" || local.endsWith("\n")) {
    return local + remote;
  }
  return `${local}\n${remote}`;
}

function resolveHunk(hunk: ConflictHunk, choice: HunkChoice): string {
  if (choice === "local") {
    return hunk.local;
  }
  if (choice === "remote") {
    return hunk.remote;
  }
  if (choice === "both") {
    return joinBoth(hunk.local, hunk.remote);
  }
  return choice.manual;
}

export function resolveRegions(
  regions: MergeRegion[],
  choices: ReadonlyArray<HunkChoice | undefined>,
): string | null {
  let text = "";
  let conflictIndex = 0;

  for (const region of regions) {
    if (region.kind === "ok") {
      text += region.text;
      continue;
    }

    const choice = choices[conflictIndex];
    conflictIndex += 1;
    if (choice === undefined) {
      return null;
    }
    text += resolveHunk(region, choice);
  }

  return text;
}

export type ConflictField = "body" | "frontmatter";

export interface PendingConflict extends MergeConflict {
  local: ArticleContent;
  remote: RemoteArticle;
  bodyChoices: Array<HunkChoice | undefined>;
  frontmatterChoices: Array<HunkChoice | undefined>;
  baseRevision?: string;
}

export function startConflict(
  local: ArticleContent,
  remote: RemoteArticle,
  outcome: MergeConflict,
  baseRevision?: string,
): PendingConflict {
  return {
    ...outcome,
    local,
    remote,
    bodyChoices: [],
    frontmatterChoices: [],
    ...(baseRevision !== undefined ? { baseRevision } : {}),
  };
}

export function chooseHunk(
  conflict: PendingConflict,
  field: ConflictField,
  hunkIndex: number,
  choice: HunkChoice,
): PendingConflict {
  const key = field === "body" ? "bodyChoices" : "frontmatterChoices";
  const choices = [...conflict[key]];
  choices[hunkIndex] = choice;
  return { ...conflict, [key]: choices };
}

export function resolveConflict(conflict: PendingConflict): ArticleContent | null {
  const body = resolveRegions(conflict.body, conflict.bodyChoices);
  const frontmatterRaw = resolveRegions(conflict.frontmatter, conflict.frontmatterChoices);
  if (body === null || frontmatterRaw === null) {
    return null;
  }
  return { body, frontmatterRaw };
}

// A database of its own because idb-keyval creates one store per database.
let conflictStore: UseStore | undefined;
function pendingConflictStore(): UseStore {
  conflictStore ??= createStore("cms-conflicts", "pending-conflicts");
  return conflictStore;
}

export function savePendingConflict(articleId: string, conflict: PendingConflict): Promise<void> {
  return set(articleId, conflict, pendingConflictStore());
}

export function loadPendingConflict(articleId: string): Promise<PendingConflict | undefined> {
  return get<PendingConflict>(articleId, pendingConflictStore());
}

export function clearPendingConflict(articleId: string): Promise<void> {
  return del(articleId, pendingConflictStore());
}

// Records saved before Phase 3 lack the base text (ADR-060).
export function knownBase(body?: string, frontmatterRaw?: string): ArticleContent | undefined {
  return body !== undefined && frontmatterRaw !== undefined ? { body, frontmatterRaw } : undefined;
}

export function mergeOnResume(
  articleType: ArticleType,
  remote: RemoteArticle,
  resumed: ResumedArticle,
  isPublishedOnMain: boolean,
): { resumed: ResumedArticle; merged: boolean; conflict?: MergeConflict } {
  if (!resumed.remoteChangedSinceEdit) {
    return { resumed, merged: false };
  }

  const outcome = mergeArticle({
    articleType,
    base: knownBase(resumed.baseBody, resumed.baseFrontmatterRaw),
    local: resumed,
    remote,
    isPublishedOnMain,
  });
  if (outcome.kind === "conflict") {
    return { resumed, merged: false, conflict: outcome };
  }

  return {
    merged: true,
    resumed: {
      ...outcome.content,
      baseRevision: remote.revision,
      baseBody: remote.body,
      baseFrontmatterRaw: remote.frontmatterRaw,
      hasUnsyncedChange: differsFromRemote(outcome.content, remote),
      remoteChangedSinceEdit: false,
      ...(resumed.autosave ? { autosave: true as const } : {}),
    },
  };
}
