import { act } from "react";

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface WaitForOptions {
  attempts?: number;
  intervalMs?: number;
  tick?: () => Promise<void> | void;
}

// Polls inside act() by default so React updates flushed by timers are
// observed; pass tick to poll without act in tests that do not render React.
export async function waitFor(
  check: () => boolean,
  description: string,
  options: WaitForOptions = {},
): Promise<void> {
  const attempts = options.attempts ?? 100;
  const intervalMs = options.intervalMs ?? 10;
  const tick = options.tick ?? (() => act(() => wait(intervalMs)));

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (check()) {
      return;
    }
    await tick();
  }

  // The last tick may be the one that made the check pass.
  if (check()) {
    return;
  }

  throw new Error(`${description} never happened`);
}
