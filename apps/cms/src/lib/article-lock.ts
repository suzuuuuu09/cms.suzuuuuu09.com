const LOCK_PREFIX = "cms:article:";
const noopRelease = () => {};

function requestLock(articleId: string, options: LockOptions): Promise<(() => void) | null> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks || typeof locks.request !== "function") {
    return Promise.resolve(noopRelease);
  }
  if (options.signal?.aborted) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    locks
      .request(`${LOCK_PREFIX}${articleId}`, options, (lock) => {
        if (!lock) {
          resolve(null);
          return;
        }
        return new Promise<void>((release) => {
          resolve(() => release());
        });
      })
      .catch(() => {
        resolve(options.signal?.aborted ? null : noopRelease);
      });
  });
}

export function acquireArticleLock(
  articleId: string,
  signal: AbortSignal,
): Promise<(() => void) | null> {
  return requestLock(articleId, { signal });
}

export function tryArticleLock(articleId: string): Promise<(() => void) | null> {
  return requestLock(articleId, { ifAvailable: true });
}
