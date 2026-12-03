import { readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type FoundMcp = {
  key: string;
  name: string;
  source: string;
  kind: "stdio" | "remote";
  command?: string;
  args?: string[];
  url?: string;
};
type Full = FoundMcp & { env?: Record<string, string> };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const strMap = (v: unknown): Record<string, string> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) if (typeof x === "string") out[k] = x;
  return Object.keys(out).length ? out : undefined;
};

function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; }
}

export function readEntry(source: string, name: string, raw: unknown): Full | undefined {
  if (!isObj(raw) || !name) return undefined;
  const key = `${source}:${name}`;
  if (typeof raw.url === "string" && raw.url) return { key, name, source, kind: "remote", url: raw.url };
  const list = strings(raw.command);
  const command = typeof raw.command === "string" ? raw.command : list[0];
  if (!command) return undefined;
  const args = typeof raw.command === "string" ? strings(raw.args) : list.slice(1);
  return { key, name, source, kind: "stdio", command, args, env: strMap(raw.env) ?? strMap(raw.environment) };
}

export function readCodexToml(text: string): Full[] {
  const found = new Map<string, Full>();
  let current: Full | undefined;
  let inEnv = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const head = /^\[([^\]]+)\]$/.exec(line);
    if (head) {
      const m = /^mcp_servers\.("([^"]+)"|[\w-]+)(\.env)?$/.exec(head[1] ?? "");
      current = undefined;
      inEnv = false;
      if (m) {
        const name = m[2] ?? m[1] ?? "";
        current = found.get(name) ?? { key: `Codex:${name}`, name, source: "Codex", kind: "stdio", args: [] };
        found.set(name, current);
        inEnv = !!m[3];
      }
      continue;
    }
    const kv = /^([\w-]+)\s*=\s*(.+)$/.exec(line);
    if (!current || !kv) continue;
    let value: unknown;
    try { value = JSON.parse(kv[2] ?? ""); } catch { continue; }
    if (inEnv) { if (typeof value === "string") (current.env ??= {})[kv[1] ?? ""] = value; continue; }
    if (kv[1] === "command" && typeof value === "string") current.command = value;
    else if (kv[1] === "args") current.args = strings(value);
    else if (kv[1] === "url" && typeof value === "string") { current.url = value; current.kind = "remote"; }
  }
  return [...found.values()].filter((s) => s.command || s.url);
}

function all(home: string): Full[] {
  const out: Full[] = [];
  const from = (source: string, servers: unknown) => {
    if (!isObj(servers)) return;
    for (const [name, raw] of Object.entries(servers)) {
      const entry = readEntry(source, name, raw);
      if (entry) out.push(entry);
    }
  };
  const claude = readJson(path.join(home, ".claude.json"));
  if (isObj(claude)) from("Claude", claude.mcpServers);
  let names: string[] = [];
  try { names = readdirSync(home); } catch {  }
  for (const dir of names.filter((n) => n.startsWith(".claude-")).sort()) {
    const profile = readJson(path.join(home, dir, ".claude.json"));
    if (isObj(profile)) from(`Claude (${dir})`, profile.mcpServers);
  }
  const gemini = readJson(path.join(home, ".gemini", "settings.json"));
  if (isObj(gemini)) from("Gemini", gemini.mcpServers);
  const opencode = readJson(path.join(home, ".config", "opencode", "opencode.json"));
  if (isObj(opencode)) from("OpenCode", opencode.mcp);
  try { out.push(...readCodexToml(readFileSync(path.join(home, ".codex", "config.toml"), "utf8"))); } catch {  }
  return out;
}

export function foundMcpServers(home = os.homedir()): FoundMcp[] {
  return all(home).map(({ env: _env, ...rest }) => rest);
}

export function foundMcpServer(key: string, home = os.homedir()): { name: string; command: string; args: string[]; env: Record<string, string> } | undefined {
  const hit = all(home).find((s) => s.key === key && s.kind === "stdio" && s.command);
  return hit ? { name: hit.name, command: hit.command!, args: hit.args ?? [], env: hit.env ?? {} } : undefined;
}
