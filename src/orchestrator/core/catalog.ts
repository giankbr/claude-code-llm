import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { AgentInfo, Transport } from "../protocol.ts";

/** Command that starts an agent (for ACP: an ACP server speaking on stdio). */
export type Launch = { command: string; args: string[] };

/** Adapter versions used with `npx` when the package is not installed locally. */
export const CLAUDE_ACP_PKG = "@agentclientprotocol/claude-agent-acp";
export const CLAUDE_ACP_VERSION = "0.113.0";
export const CODEX_ACP_PKG = "@agentclientprotocol/codex-acp";
export const CODEX_ACP_VERSION = "2.12.1";

/** The repo's `node_modules/.bin`, resolved relative to this file. */
const LOCAL_BIN = new URL("../../../node_modules/.bin/", import.meta.url).pathname;

type Resolved = { launch: Launch } | { reason: string };
type Entry = {
  id: string;
  name: string;
  transport: Transport;
  resolve: () => Resolved | Promise<Resolved>;
  /**
   * Why the agent cannot be used although it is installed (not signed in), or
   * undefined. Only the catalog list asks; launching does not, so a stale
   * answer never blocks a start that would work.
   */
  signedOut?: () => Promise<string | undefined>;
};

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Absolute path of `bin` on PATH, or null. */
export function which(bin: string, envPath = process.env.PATH || ""): string | null {
  if (bin.includes("/")) return isExecutable(bin) ? bin : null;
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, bin);
    if (isExecutable(file)) return file;
  }
  return null;
}

/** An npm ACP adapter: the locally installed bin when present, else `npx -y <pkg>@<pinned>`. */
function npmAdapter(bin: string, pkg: string, version: string): Resolved {
  const local = path.join(LOCAL_BIN, bin);
  if (isExecutable(local)) return { launch: { command: local, args: [] } };
  const onPath = which(bin);
  if (onPath) return { launch: { command: onPath, args: [] } };
  const npx = which("npx");
  if (npx) return { launch: { command: npx, args: ["-y", `${pkg}@${version}`] } };
  return { reason: `${pkg} is not installed and npx was not found` };
}

/** `gemini --help` output per binary path; old versions have no ACP flag. */
const geminiHelp = new Map<string, Promise<string>>();

async function resolveGemini(): Promise<Resolved> {
  const bin = which("gemini");
  if (!bin) return { reason: "gemini is not installed" };
  // Keyed by the real file and its mtime, so an upgraded CLI is noticed without a daemon restart.
  let key = bin;
  try { const real = realpathSync(bin); key = `${real}:${statSync(real).mtimeMs}`; } catch { /* keep the path */ }
  let help = geminiHelp.get(key);
  if (!help) {
    help = new Promise<string>((resolve) => {
      execFile(bin, ["--help"], { timeout: 10_000 }, (_err, stdout, stderr) => resolve(`${stdout}\n${stderr}`));
    });
    geminiHelp.clear();
    geminiHelp.set(key, help);
  }
  const text = await help;
  if (/--acp\b/.test(text)) return { launch: { command: bin, args: ["--acp"] } };
  if (/--experimental-acp\b/.test(text)) return { launch: { command: bin, args: ["--experimental-acp"] } };
  return { reason: "this gemini version is too old (no --acp); update it" };
}

export const CLAUDE_SIGNED_OUT = "Not signed in. Run `claude auth login` in a terminal.";
const SIGN_IN_CACHE_MS = 60_000;
const SIGN_IN_TIMEOUT_MS = 3_000;

/**
 * True only when the `claude` CLI at `bin` says it is signed out:
 * `claude auth status --json` exits with 1 and prints `"loggedIn": false`
 * (checked against Claude Code 2.1). A missing or slow CLI, another exit code
 * or other output all mean "unknown", which counts as signed in — a real
 * launch then decides.
 */
export function claudeSignedOut(bin: string, timeoutMs = SIGN_IN_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        bin,
        ["auth", "status", "--json"],
        { timeout: timeoutMs, encoding: "utf8", maxBuffer: 1024 * 1024, windowsHide: true },
        (err, stdout) => {
          if (!err || (err as { code?: unknown }).code !== 1) return resolve(false);
          try {
            const parsed = JSON.parse(String(stdout)) as { loggedIn?: unknown };
            resolve(!!parsed && typeof parsed === "object" && parsed.loggedIn === false);
          } catch {
            resolve(false);
          }
        }
      );
      child.stdin?.on("error", () => {});
      child.stdin?.end();
    } catch {
      resolve(false);
    }
  });
}

const signInChecks = new Map<string, { at: number; signedOut: Promise<boolean> }>();

/** `claudeSignedOut` for the `claude` on PATH, cached for about a minute. */
function claudeSignedOutCached(): Promise<boolean> {
  const bin = which("claude");
  if (!bin) return Promise.resolve(false);
  const hit = signInChecks.get(bin);
  if (hit && Date.now() - hit.at < SIGN_IN_CACHE_MS) return hit.signedOut;
  const signedOut = claudeSignedOut(bin);
  signInChecks.set(bin, { at: Date.now(), signedOut });
  return signedOut;
}

const BUILT_IN: Entry[] = [
  {
    id: "claude",
    name: "Claude",
    transport: "acp",
    resolve: () => npmAdapter("claude-agent-acp", CLAUDE_ACP_PKG, CLAUDE_ACP_VERSION),
    signedOut: async () => ((await claudeSignedOutCached()) ? CLAUDE_SIGNED_OUT : undefined),
  },
  {
    id: "codex",
    name: "Codex",
    transport: "acp",
    resolve: () => npmAdapter("codex-acp", CODEX_ACP_PKG, CODEX_ACP_VERSION),
  },
  {
    id: "opencode",
    name: "OpenCode",
    transport: "acp",
    resolve: () => {
      const bin = which("opencode");
      return bin ? { launch: { command: bin, args: ["acp"] } } : { reason: "opencode is not installed" };
    },
  },
  { id: "gemini", name: "Gemini", transport: "acp", resolve: resolveGemini },
  {
    id: "bash",
    name: "Shell",
    transport: "pty",
    resolve: () => ({ launch: { command: process.env.SHELL || "bash", args: [] } }),
  },
];

/**
 * Extra or replacement ACP agents from the `MAESTRO_ACP_AGENTS` env var:
 * a JSON object `{ "<id>": { "command": string, "args"?: string[], "name"?: string } }`.
 * Used by tests to run a fake agent through the real daemon path, and usable
 * to try an agent that is not in the built-in list.
 */
function overrides(): Entry[] {
  const raw = process.env.MAESTRO_ACP_AGENTS;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Record<string, { command?: unknown; args?: unknown; name?: unknown }>;
    return Object.entries(parsed).flatMap(([id, v]): Entry[] => {
      if (!v || typeof v.command !== "string") return [];
      const launch: Launch = {
        command: v.command,
        args: Array.isArray(v.args) ? v.args.map(String) : [],
      };
      return [{ id, name: typeof v.name === "string" ? v.name : id, transport: "acp", resolve: () => ({ launch }) }];
    });
  } catch {
    return [];
  }
}

function entries(): Entry[] {
  const extra = overrides();
  const replaced = new Set(extra.map((e) => e.id));
  return [...BUILT_IN.filter((e) => !replaced.has(e.id)), ...extra];
}

/** The catalog with availability, for `GET /api/agents`. */
export async function listAgents(): Promise<AgentInfo[]> {
  return Promise.all(
    entries().map(async (e): Promise<AgentInfo> => {
      const r = await e.resolve();
      const info: AgentInfo = { id: e.id, name: e.name, transport: e.transport, available: "launch" in r };
      if ("reason" in r) info.reason = r.reason;
      else {
        const reason = await e.signedOut?.();
        if (reason) {
          info.available = false;
          info.reason = reason;
        }
      }
      return info;
    })
  );
}

/** Launch command of an ACP agent. Throws with a message for the user when it cannot be started. */
export async function resolveAcpLaunch(id: string): Promise<Launch> {
  const entry = entries().find((e) => e.id === id);
  if (!entry) throw new Error(`Unknown agent "${id}"`);
  if (entry.transport !== "acp") throw new Error(`${entry.name} does not support structured sessions`);
  const r = await entry.resolve();
  if ("reason" in r) throw new Error(r.reason);
  return r.launch;
}
