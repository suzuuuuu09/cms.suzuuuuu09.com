import { execFile } from "node:child_process";
import { promisify } from "node:util";
import packageJson from "../package.json";
import { findInstalledTextlintDir, TEXTLINT_UNAVAILABLE_HINT } from "./textlint";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  hint?: string;
}

const TOOL_TIMEOUT_MS = 10_000;
const REQUIRED_NODE = packageJson.engines.node.replace(">=", "");
const BUN_IMAGE_PROBE = "console.log(Bun.version); process.exit(Bun.Image ? 0 : 1)";

const run = promisify(execFile);

async function checkCommand(
  name: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  failure: { detail: string; hint: string },
): Promise<DoctorCheck> {
  try {
    const { stdout } = await run(name, args, { env, timeout: TOOL_TIMEOUT_MS });
    return { name, ok: true, detail: stdout.trim() };
  } catch {
    return { name, ok: false, ...failure };
  }
}

export function checkNode(version: string): DoctorCheck {
  const ok = version.localeCompare(REQUIRED_NODE, "en", { numeric: true }) >= 0;

  return {
    name: "node",
    ok,
    detail: version,
    ...(ok ? {} : { hint: `Node.js を ${REQUIRED_NODE} 以上に更新してください。` }),
  };
}

function checkTextlint(env: NodeJS.ProcessEnv): DoctorCheck {
  const dir = findInstalledTextlintDir(env);

  return dir === undefined
    ? {
        name: "textlint",
        ok: false,
        detail: "校正用のファイルがありません（cms article lint が使えません）",
        hint: TEXTLINT_UNAVAILABLE_HINT,
      }
    : { name: "textlint", ok: true, detail: dir };
}

export async function checkLocalTools(env: NodeJS.ProcessEnv): Promise<DoctorCheck[]> {
  const [bun, cloudflared] = await Promise.all([
    checkCommand("bun", ["-e", BUN_IMAGE_PROBE], env, {
      detail: "Bun がないか、画像の変換に対応していません（cms image upload が使えません）",
      hint: "Bun をインストールするか、最新版に更新してください。",
    }),
    checkCommand("cloudflared", ["--version"], env, {
      detail: "cloudflared を実行できません（ログインできません）",
      hint: "cloudflared をインストールし、PATH に追加してください。",
    }),
  ]);

  return [checkNode(process.versions.node), bun, cloudflared, checkTextlint(env)];
}
