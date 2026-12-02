/**
 * The runnable scripts of a thread's working folder (`GET /api/scripts`).
 * See CONTRACT.md, "Scripts". This only lists; the client runs
 * `<runner> run <name>` in the thread's terminal.
 *
 * A missing or malformed package.json is not an error: the list is empty.
 */
import fs from "node:fs";
import path from "node:path";

export type ScriptEntry = { name: string; command: string };
export type ScriptList = { runner: string | null; scripts: ScriptEntry[] };

const SCRIPTS_MAX = 200;

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

/** The package manager by lockfile; `npm` when a package.json has no lockfile. */
async function detectRunner(folder: string): Promise<string> {
  if ((await fileExists(path.join(folder, "bun.lockb"))) || (await fileExists(path.join(folder, "bun.lock")))) return "bun";
  if (await fileExists(path.join(folder, "pnpm-lock.yaml"))) return "pnpm";
  if (await fileExists(path.join(folder, "yarn.lock"))) return "yarn";
  return "npm";
}

/** `GET /api/scripts`: the `scripts` of the folder's package.json, and the runner to use. */
export async function readScripts(folder: string): Promise<ScriptList> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(path.join(folder, "package.json"), "utf8");
  } catch {
    return { runner: null, scripts: [] };
  }
  const runner = await detectRunner(folder);
  const scripts: ScriptEntry[] = [];
  try {
    const j: unknown = JSON.parse(raw);
    if (j && typeof j === "object" && !Array.isArray(j)) {
      const s = (j as Record<string, unknown>).scripts;
      if (s && typeof s === "object" && !Array.isArray(s)) {
        for (const [name, command] of Object.entries(s as Record<string, unknown>)) {
          if (typeof command !== "string") continue;
          scripts.push({ name, command });
          if (scripts.length >= SCRIPTS_MAX) break;
        }
      }
    }
  } catch {
    // malformed package.json: no scripts, but a package.json is there so the runner stays
  }
  return { runner, scripts };
}
