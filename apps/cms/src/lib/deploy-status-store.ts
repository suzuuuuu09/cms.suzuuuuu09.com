import type { DeployStatusResult } from "@cms/api-contract/schemas";

/**
 * The most recent publish's deploy state for one article, kept only in this
 * tab's memory (ADR-086 Decision 4). Nothing is written to IndexedDB or the
 * server, so a reload forgets it, exactly as ADR-083 requires.
 */
export interface RecentDeployStatus {
  commitSha: string;
  /** `null` while the first read is still in flight: effectively pending. */
  status: DeployStatusResult | null;
}

export type DeployStatusSnapshot = ReadonlyMap<string, RecentDeployStatus>;

// The same cadence ADR-083 set for the publish dialog: every 10 seconds,
// giving up after about ten minutes (60 attempts).
const POLL_INTERVAL_MS = 10_000;
const POLL_MAX_ATTEMPTS = 60;

interface Watch {
  cancelled: boolean;
  attempts: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const entries = new Map<string, RecentDeployStatus>();
const watches = new Map<string, Watch>();
const listeners = new Set<() => void>();
let snapshot: DeployStatusSnapshot = new Map(entries);

function emit(key: string, entry: RecentDeployStatus): void {
  entries.set(key, entry);
  snapshot = new Map(entries);
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeDeployStatuses(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getDeployStatusSnapshot(): DeployStatusSnapshot {
  return snapshot;
}

/**
 * Keeps reading one pushed commit's deploy state under `key` (the article ID
 * when known) until GitHub settles it or the attempt budget runs out. The
 * watch lives here rather than in the publish dialog, so closing the dialog
 * does not stop it (ADR-086 Decision 4). Watching a key again replaces the
 * previous watch, which is how a newer publish supersedes an older one.
 */
export function watchDeployStatus(
  key: string,
  commitSha: string,
  loadDeployStatus: (commitSha: string) => Promise<DeployStatusResult>,
): void {
  const previous = watches.get(key);
  if (previous) {
    previous.cancelled = true;
    if (previous.timer !== undefined) {
      clearTimeout(previous.timer);
    }
  }
  const watch: Watch = { cancelled: false, attempts: 0, timer: undefined };
  watches.set(key, watch);
  emit(key, { commitSha, status: null });

  const poll = async (): Promise<void> => {
    watch.attempts += 1;
    let result: DeployStatusResult | null = null;
    try {
      result = await loadDeployStatus(commitSha);
    } catch {
      // A transient failure (5xx, dropped connection, token issuance) is
      // not the state: keep watching until the attempt budget runs out.
      result = null;
    }
    if (watch.cancelled || watches.get(key) !== watch) {
      return;
    }
    if (result !== null) {
      emit(key, { commitSha, status: result });
    }
    if (result !== null && result.status !== "pending") {
      watches.delete(key);
      return;
    }
    if (watch.attempts >= POLL_MAX_ATTEMPTS) {
      // Still unsettled after about ten minutes: say so instead of
      // claiming it is still checking.
      emit(key, { commitSha, status: { status: "unknown", runUrl: null } });
      watches.delete(key);
      return;
    }
    watch.timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
  };
  void poll();
}
