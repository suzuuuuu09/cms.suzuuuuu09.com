import { execFile, spawn } from "node:child_process";
import { readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { authRequired, CliError } from "./errors";

function cloudflaredFailed(error: unknown): CliError {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") {
    return new CliError("CLOUDFLARED_NOT_FOUND", "cloudflared が見つかりません。", {
      hint: "cloudflared をインストールし、PATH に追加してください。",
    });
  }
  return new CliError("AUTH_FAILED", "cloudflared の認証処理に失敗しました。", {
    hint: "接続と CMS_API_URL を確認してください。",
    cause: error,
  });
}

/** Never opens a browser: `access token` only prints a token that `auth login` stored. */
export function readAccessToken(origin: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ["access", "token", `--app=${origin}`];

    execFile("cloudflared", args, { signal }, (error, stdout, stderr) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }

      const token = stdout.trim();
      if (!error && token) {
        resolve(token);
        return;
      }

      // cloudflared also exits with 1 when it cannot reach Access; only this text tells them apart.
      const hasNoToken = !error || stderr.includes("Unable to find token");
      reject(hasNoToken ? authRequired() : cloudflaredFailed(error));
    });
  });
}

export function login(origin: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeoutError = () =>
      new CliError("TIMEOUT", "時間内に応答がありませんでした。", {
        hint: "ブラウザでの承認が間に合いませんでした。`--timeout` を長くしてやり直してください。",
        cause: signal.reason,
      });
    if (signal.aborted) {
      reject(timeoutError());
      return;
    }

    // Without --quiet cloudflared prints the token.
    const child = spawn("cloudflared", ["access", "login", "--quiet", origin], {
      stdio: ["ignore", process.stderr, process.stderr],
    });

    // The browser approval wait is the deadline too: ending cloudflared here
    // keeps `auth login` from hanging until the user kills it by hand.
    // Whichever settles first wins, so a child that already exited 0 is not
    // flipped to TIMEOUT by a deadline firing right afterwards.
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill();
      // SIGTERM can be ignored; escalate so the child cannot outlive login.
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
      reject(timeoutError());
    };
    signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(cloudflaredFailed(error));
    });
    child.on("exit", (code) => {
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (code === 0) {
        resolve();
      } else {
        reject(cloudflaredFailed(new Error(`cloudflared exited with ${code}`)));
      }
    });
  });
}

const NOT_LOGGED_OUT_HINT = "ログイン情報は消していません。接続と CMS_API_URL を確認してください。";

/**
 * cloudflared has no logout, and Access's logout URL would end the Web sessions
 * too, so this removes the files it stored, by name and without reading them (ADR-064).
 */
export async function logout(
  origin: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  tokenDir = join(homedir(), ".cloudflared"),
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(origin, { method: "HEAD", redirect: "manual", signal });
  } catch (cause) {
    const options = { hint: NOT_LOGGED_OUT_HINT, cause };
    throw signal.aborted
      ? new CliError("TIMEOUT", "時間内に応答がありませんでした。", options)
      : new CliError("NETWORK_ERROR", "Cloudflare Access と通信できませんでした。", options);
  }

  const location = response.headers.get("location");
  const teamHost = location && URL.canParse(location) ? new URL(location).hostname : "";
  if (!teamHost.endsWith(".cloudflareaccess.com")) {
    throw new CliError("AUTH_FAILED", "Cloudflare Access のチームを確認できません。", {
      hint: NOT_LOGGED_OUT_HINT,
    });
  }

  const files = await readdir(tokenDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  });

  const appPrefix = `${new URL(origin).hostname}-`;
  const isAppToken = (name: string) =>
    name.startsWith(appPrefix) && /^[0-9a-f]{64}-token(\.url)?$/.test(name.slice(appPrefix.length));
  // The team token must go too: cloudflared would silently exchange it for a new app token.
  const stored = files.filter((name) => isAppToken(name) || name === `${teamHost}-org-token`);
  await Promise.all(stored.map((name) => rm(join(tokenDir, name), { force: true })));
}
