import { type ArticleType, checkDraftFrontmatter } from "@cms/api-contract/schemas";
import { createStore, del, get, set, type UseStore } from "idb-keyval";
import { diff3Merge, diffComm } from "node-diff3";
import type { ArticleContent, RemoteArticle } from "@/lib/unsynced-changes";

export interface MergeInput {
  articleType: ArticleType;
  // Missing for records saved before base text was kept (Phase 2).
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

// Lines keep their "\n" so joining them restores the text byte for byte,
// including a missing final newline.
function splitLines(text: string): string[] {
  return text.split(/(?<=\n)/);
}

/** The changed stretches between two texts, in order; unchanged lines are left out. */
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

// Without a base every difference is a conflict: guessing which side
// changed could silently drop the other device's edit.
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

  // Each side can be valid while their line-wise union is not (two
  // exclusive fields, or broken YAML). Such a frontmatter is offered whole
  // for resolution, also next to body hunks: resolving only the body would
  // otherwise leave a frontmatter nobody can save.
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

/**
 * Rebuilds the text from the choices given per conflict hunk, in order.
 * Returns null while any hunk is still undecided.
 */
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

/** An unresolved merge as shown in the conflict resolution view. */
export interface PendingConflict extends MergeConflict {
  // The device text the hunks were computed from. A stored resolution only
  // applies while the unsynced change still holds this text; otherwise it
  // would replace newer edits with old hunks.
  local: ArticleContent;
  // The remote the hunks were computed against; saving sends its revision,
  // so a remote that moved on again answers 409 and is merged once more.
  remote: RemoteArticle;
  bodyChoices: Array<HunkChoice | undefined>;
  frontmatterChoices: Array<HunkChoice | undefined>;
}

export function startConflict(
  local: ArticleContent,
  remote: RemoteArticle,
  outcome: MergeConflict,
): PendingConflict {
  return { ...outcome, local, remote, bodyChoices: [], frontmatterChoices: [] };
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

/** The resolved article, or null while any hunk is still undecided. */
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
