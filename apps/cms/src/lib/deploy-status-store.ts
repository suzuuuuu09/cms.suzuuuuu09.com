import type { DeployStatusResult } from "@cms/api-contract/schemas";

export interface RecentDeployStatus {
  commitSha: string;
  status: DeployStatusResult | null;
}

export type DeployStatusSnapshot = ReadonlyMap<string, RecentDeployStatus>;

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
      emit(key, { commitSha, status: { status: "unknown", runUrl: null } });
      watches.delete(key);
      return;
    }
    watch.timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
  };
  void poll();
}
