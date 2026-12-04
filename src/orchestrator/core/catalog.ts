import { SHELL } from "../paths.ts";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentInfo, Transport } from "../protocol.ts";

export type Launch = { command: string; args: string[] };

export const CLAUDE_ACP_PKG = "@agentclientprotocol/claude-agent-acp";
export const CLAUDE_ACP_VERSION = "0.113.0";
export const CODEX_ACP_PKG = "@agentclientprotocol/codex-acp";
export const CODEX_ACP_VERSION = "2.12.1";

const LOCAL_BIN = fileURLToPath(new URL("../../../node_modules/.bin/", import.meta.url));

type Resolved = { launch: Launch } | { reason: string };
type Entry = {
  id: string;
  name: string;
  transport: Transport;
  resolve: () => Resolved | Promise<Resolved>;
  signedOut?: () => Promise<string | undefined>;
  detail?: () => string | undefined;
  login?: string;
  dir?: string;
};

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function which(bin: string, envPath = process.env.PATH || ""): string | null {
  const exts = process.platform === "win32" && !path.extname(bin) ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  if (bin.includes("/") || bin.includes("\\")) return exts.map((e) => bin + e).find(isExecutable) ?? null;
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const file = path.join(dir, bin + ext);
      if (isExecutable(file)) return file;
    }
  }
  return null;
}

function npmAdapter(bin: string, pkg: string, version: string): Resolved {
  const local = path.join(LOCAL_BIN, bin);
  if (isExecutable(local)) return { launch: { command: local, args: [] } };
  const onPath = which(bin);
  if (onPath) return { launch: { command: onPath, args: [] } };
  const npx = which("npx");
  if (npx) return { launch: { command: npx, args: ["-y", `${pkg}@${version}`] } };
  return { reason: `${pkg} is not installed and npx was not found` };
}

const geminiHelp = new Map<string, Promise<string>>();

async function resolveGemini(): Promise<Resolved> {
  const bin = which("gemini");
  if (!bin) return { reason: "gemini is not installed" };
  let key = bin;
  try { const real = realpathSync(bin); key = `${real}:${statSync(real).mtimeMs}`; } catch {  }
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

function profileEnv(configDir?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  else delete env.CLAUDE_CONFIG_DIR;
  return env;
}

export const CLAUDE_SIGNED_OUT = "Not signed in. Run `claude auth login` in a terminal.";
const SIGN_IN_CACHE_MS = 60_000;
const SIGN_IN_TIMEOUT_MS = 3_000;

export function claudeSignedOut(bin: string, timeoutMs = SIGN_IN_TIMEOUT_MS, configDir?: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        bin,
        ["auth", "status", "--json"],
        { timeout: timeoutMs, encoding: "utf8", maxBuffer: 1024 * 1024, windowsHide: true, env: profileEnv(configDir) },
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

function claudeSignedOutCached(configDir?: string): Promise<boolean> {
  const bin = which("claude");
  if (!bin) return Promise.resolve(false);
  const key = `${bin}\n${configDir ?? ""}`;
  const hit = signInChecks.get(key);
  if (hit && Date.now() - hit.at < SIGN_IN_CACHE_MS) return hit.signedOut;
  const signedOut = claudeSignedOut(bin, SIGN_IN_TIMEOUT_MS, configDir);
  signInChecks.set(key, { at: Date.now(), signedOut });
  return signedOut;
}

function claudeAccount(file: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { oauthAccount?: { emailAddress?: unknown } };
    const email = parsed.oauthAccount?.emailAddress;
    return typeof email === "string" && email ? email : undefined;
  } catch {
    return undefined;
  }
}

export type ClaudeProfile = { id: string; dir: string };

const SHELL_FILES = [".zshenv", ".zprofile", ".zshrc", ".bash_profile", ".bashrc", ".profile"];
const PROFILE_ALIAS = /^\s*alias\s+([A-Za-z][\w-]*)=(['"])\s*CLAUDE_CONFIG_DIR=(\S+)\s+claude\s*\2\s*(?:#.*)?$/;

export function claudeProfiles(text: string, home: string, taken: ReadonlySet<string> = new Set()): ClaudeProfile[] {
  const out: ClaudeProfile[] = [];
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    const m = PROFILE_ALIAS.exec(line);
    if (!m) continue;
    const id = m[1] ?? "";
    const raw = (m[3] ?? "").replace(/^["']|["']$/g, "");
    const dir = path.resolve(raw.replace(/^(\$HOME|\$\{HOME\}|~)(?=\/|$)/, home));
    if (!id || taken.has(id) || seen.has(id) || !path.isAbsolute(dir) || dir.includes("$")) continue;
    try { if (!statSync(dir).isDirectory()) continue; } catch { continue; }
    seen.add(id);
    out.push({ id, dir });
  }
  return out;
}

function profileEntries(taken: ReadonlySet<string>): Entry[] {
  if (process.env.PODYUM_CLAUDE_PROFILES === "off") return [];
  const home = os.homedir();
  let text = "";
  for (const name of SHELL_FILES) {
    try { text += readFileSync(path.join(home, name), "utf8") + "\n"; } catch {  }
  }
  return claudeProfiles(text, home, taken).map((p): Entry => {
    const n = /^claude[-_]?(\d+)$/i.exec(p.id);
    return {
      id: p.id,
      name: n ? `Claude ${n[1]}` : `Claude (${p.id})`,
      transport: "acp",
      resolve: () => {
        const r = npmAdapter("claude-agent-acp", CLAUDE_ACP_PKG, CLAUDE_ACP_VERSION);
        if ("reason" in r) return r;
        return { launch: { command: "/usr/bin/env", args: [`CLAUDE_CONFIG_DIR=${p.dir}`, r.launch.command, ...r.launch.args] } };
      },
      signedOut: async () => ((await claudeSignedOutCached(p.dir)) ? `Not signed in. Run \`${p.id} auth login\` in a terminal.` : undefined),
      detail: () => claudeAccount(path.join(p.dir, ".claude.json")),
      login: `CLAUDE_CONFIG_DIR="${p.dir}" claude auth login`,
      dir: p.dir,
    };
  });
}

const BUILT_IN: Entry[] = [
  {
    id: "claude",
    name: "Claude",
    transport: "acp",
    resolve: () => {
      const r = npmAdapter("claude-agent-acp", CLAUDE_ACP_PKG, CLAUDE_ACP_VERSION);
      if ("reason" in r || !process.env.CLAUDE_CONFIG_DIR) return r;
      return { launch: { command: "/usr/bin/env", args: ["-u", "CLAUDE_CONFIG_DIR", r.launch.command, ...r.launch.args] } };
    },
    signedOut: async () => ((await claudeSignedOutCached()) ? CLAUDE_SIGNED_OUT : undefined),
    detail: () => claudeAccount(path.join(os.homedir(), ".claude.json")),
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
    resolve: () => ({ launch: { command: SHELL, args: [] } }),
  },
];

function overrides(): Entry[] {
  const raw = process.env.PODYUM_ACP_AGENTS;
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
  const base = BUILT_IN.filter((e) => !replaced.has(e.id));
  const taken = new Set([...BUILT_IN.map((e) => e.id), ...replaced]);
  const at = base.findIndex((e) => e.id === "claude") + 1;
  return [...base.slice(0, at), ...profileEntries(taken), ...base.slice(at), ...extra];
}

let onlyClaude: string | undefined;
export function pinClaudeAccount(id?: string): void {
  onlyClaude = id || undefined;
}
const isClaude = (e: Entry): boolean => e.id === "claude" || e.login !== undefined;
function pinnedClaude(list: Entry[]): Entry | undefined {
  return onlyClaude ? list.find((e) => e.id === onlyClaude && isClaude(e)) : undefined;
}

export function claudeConfigDir(): string | undefined {
  return pinnedClaude(entries())?.dir;
}

export async function listAgents(): Promise<AgentInfo[]> {
  const all = entries();
  const pin = pinnedClaude(all);
  return Promise.all(
    all.map(async (e): Promise<AgentInfo> => {
      const r = await e.resolve();
      const info: AgentInfo = { id: e.id, name: e.name, transport: e.transport, available: "launch" in r };
      if (pin && isClaude(e) && e !== pin) {
        info.hidden = true;
        info.use = pin.id;
      }
      const detail = e.detail?.();
      if (detail) info.detail = detail;
      if (e.login) info.login = e.login;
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

export async function resolveAcpLaunch(id: string): Promise<Launch> {
  const all = entries();
  let entry = all.find((e) => e.id === id);
  if (!entry) throw new Error(`Unknown agent "${id}"`);
  const pin = pinnedClaude(all);
  if (pin && isClaude(entry)) entry = pin;
  if (entry.transport !== "acp") throw new Error(`${entry.name} does not support structured sessions`);
  const r = await entry.resolve();
  if ("reason" in r) throw new Error(r.reason);
  return r.launch;
}
