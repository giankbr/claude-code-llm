import { createReadStream } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

export type Tokens = { input: number; output: number; cacheWrite: number; cacheRead: number; messages: number };
export type UsageReport = {
  at: number;
  last5h: Tokens;
  today: Tokens;
  week: Tokens;
  models: ({ model: string } & Tokens)[];
  folders: ({ folder: string } & Tokens)[];
  agents: ({ agent: string } & Tokens)[];
  days: ({ day: string } & Tokens)[];
  sources: string[];
  partial: boolean;
};

const WEEK_MS = 7 * 24 * 3600_000;
const CACHE_MS = 120_000;
const BUDGET_MS = 20_000;

export const zero = (): Tokens => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0, messages: 0 });
const total = (t: Tokens): number => t.input + t.output + t.cacheWrite + t.cacheRead;
function add(to: Tokens, u: Tokens): void {
  to.input += u.input; to.output += u.output; to.cacheWrite += u.cacheWrite; to.cacheRead += u.cacheRead; to.messages += u.messages;
}

export type UsageLine = { key: string; ts: number; model: string; folder: string; tokens: Tokens; agent?: string };

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export function parseUsageLine(line: string): UsageLine | undefined {
  if (!line.includes('"usage"') || !line.includes('"assistant"')) return undefined;
  let d: Record<string, unknown>;
  try { d = JSON.parse(line) as Record<string, unknown>; } catch { return undefined; }
  if (d.type !== "assistant") return undefined;
  const m = d.message as { id?: unknown; model?: unknown; usage?: Record<string, unknown> } | undefined;
  const u = m?.usage;
  if (!m || !u || typeof u !== "object") return undefined;
  const ts = typeof d.timestamp === "string" ? Date.parse(d.timestamp) : NaN;
  if (!Number.isFinite(ts)) return undefined;
  const model = typeof m.model === "string" && m.model ? m.model : "unknown";
  if (model === "<synthetic>") return undefined;
  return {
    key: `${typeof m.id === "string" ? m.id : ""}:${typeof d.requestId === "string" ? d.requestId : ""}`,
    ts,
    model,
    folder: typeof d.cwd === "string" ? d.cwd : "",
    tokens: { input: num(u.input_tokens), output: num(u.output_tokens), cacheWrite: num(u.cache_creation_input_tokens), cacheRead: num(u.cache_read_input_tokens), messages: 1 },
  };
}

const dayOf = (ts: number): string => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export function summarise(lines: Iterable<UsageLine>, now: number, home = os.homedir()): Omit<UsageReport, "sources" | "partial"> {
  const seen = new Set<string>();
  const last5h = zero(), today = zero(), week = zero();
  const models = new Map<string, Tokens>(), folders = new Map<string, Tokens>(), agents = new Map<string, Tokens>(), days = new Map<string, Tokens>();
  for (let i = 6; i >= 0; i--) days.set(dayOf(now - i * 24 * 3600_000), zero());
  const todayKey = dayOf(now);
  for (const l of lines) {
    if (l.ts < now - WEEK_MS || l.ts > now + 60_000) continue;
    if (l.key !== ":" && seen.has(l.key)) continue;
    seen.add(l.key);
    add(week, l.tokens);
    if (l.ts >= now - 5 * 3600_000) add(last5h, l.tokens);
    const day = dayOf(l.ts);
    if (day === todayKey) add(today, l.tokens);
    const bucket = days.get(day);
    if (bucket) add(bucket, l.tokens);
    for (const [map, key] of [[models, l.model], [folders, l.folder || "(unknown)"], [agents, l.agent || "claude"]] as const) {
      let t = map.get(key);
      if (!t) map.set(key, (t = zero()));
      add(t, l.tokens);
    }
  }
  const sorted = <K extends string>(map: Map<string, Tokens>, name: K) =>
    [...map].sort((a, b) => total(b[1]) - total(a[1])).map(([k, t]) => ({ [name]: k, ...t }) as { [P in K]: string } & Tokens);
  const tilde = (p: string) => (p === home || p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p);
  return {
    at: now, last5h, today, week,
    models: sorted(models, "model"),
    folders: sorted(folders, "folder").slice(0, 12).map((f) => ({ ...f, folder: tilde(f.folder) })),
    agents: sorted(agents, "agent"),
    days: [...days].map(([day, t]) => ({ day, ...t })),
  };
}

export async function logRoots(home: string): Promise<string[]> {
  const roots = new Set<string>();
  let names: string[] = [];
  try { names = await readdir(home); } catch {  }
  for (const name of names) {
    if (name !== ".claude" && !name.startsWith(".claude-")) continue;
    try { roots.add(await realpath(path.join(home, name, "projects"))); } catch {  }
  }
  return [...roots];
}

async function recentLogs(root: string, since: number): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 4) await walk(full, depth + 1); continue; }
      if (!e.name.endsWith(".jsonl")) continue;
      try { if ((await stat(full)).mtimeMs >= since) out.push(full); } catch {  }
    }
  };
  await walk(root, 0);
  return out;
}

type Parse = (line: string) => UsageLine | undefined;

async function readLog(file: string, since: number, into: UsageLine[], deadline: number, parse: Parse = parseUsageLine): Promise<boolean> {
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const line of rl) {
      if ((++n & 1023) === 0 && Date.now() > deadline) return false;
      const u = parse(line);
      if (u && u.ts >= since) into.push(u);
    }
  } catch {  }
  finally { rl.close(); }
  return true;
}

export function codexParser(file: string): Parse {
  let model = "codex", folder = "", n = 0;
  return (line) => {
    if (!line.includes('"turn_context"') && !line.includes('"token_count"')) return undefined;
    let d: { timestamp?: unknown; type?: unknown; payload?: Record<string, unknown> };
    try { d = JSON.parse(line); } catch { return undefined; }
    const p = d.payload;
    if (!p) return undefined;
    if (d.type === "turn_context") {
      if (typeof p.model === "string" && p.model) model = p.model;
      if (typeof p.cwd === "string") folder = p.cwd;
      return undefined;
    }
    if (p.type !== "token_count") return undefined;
    const u = (p.info as { last_token_usage?: Record<string, unknown> } | null)?.last_token_usage;
    const ts = typeof d.timestamp === "string" ? Date.parse(d.timestamp) : NaN;
    if (!u || !Number.isFinite(ts)) return undefined;
    const cached = num(u.cached_input_tokens);
    return {
      key: `codex:${file}:${++n}`, ts, model, folder, agent: "codex",
      tokens: { input: Math.max(0, num(u.input_tokens) - cached), output: num(u.output_tokens) + num(u.reasoning_output_tokens), cacheWrite: 0, cacheRead: cached, messages: 1 },
    };
  };
}

export function codexLimits(line: string): { label: string; used: number; resets?: string }[] {
  let d: { payload?: { type?: unknown; rate_limits?: Record<string, { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown; resets_in_seconds?: unknown } | null> } };
  try { d = JSON.parse(line); } catch { return []; }
  const r = d.payload?.type === "token_count" ? d.payload.rate_limits : undefined;
  if (!r) return [];
  const out: { label: string; used: number; resets?: string }[] = [];
  for (const w of [r.primary, r.secondary]) {
    if (!w || typeof w.used_percent !== "number") continue;
    const mins = typeof w.window_minutes === "number" ? w.window_minutes : 0;
    const label = mins >= 10080 ? "Week" : mins >= 60 ? `${Math.round(mins / 60)} hours` : "Session";
    const at = typeof w.resets_at === "number" ? w.resets_at * 1000 : typeof w.resets_in_seconds === "number" ? Date.now() + w.resets_in_seconds * 1000 : 0;
    out.push({ label, used: Math.round(w.used_percent), ...(at ? { resets: new Date(at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }) } : {}) });
  }
  return out;
}

export async function latestCodexLimits(home = os.homedir()): Promise<{ label: string; used: number; resets?: string }[]> {
  const files = await recentLogs(path.join(home, ".codex", "sessions"), Date.now() - WEEK_MS);
  const stamped = await Promise.all(files.map(async (f) => ({ f, at: (await stat(f).catch(() => undefined))?.mtimeMs ?? 0 })));
  for (const { f } of stamped.sort((a, b) => b.at - a.at).slice(0, 3)) {
    const lines = (await readFile(f, "utf8").catch(() => "")).split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]!.includes('"rate_limits"')) continue;
      const got = codexLimits(lines[i]!);
      if (got.length) return got;
    }
  }
  return [];
}

export function geminiParser(file: string, folder: string): Parse {
  return (line) => {
    if (!line.includes('"tokens"')) return undefined;
    let d: Record<string, unknown>;
    try { d = JSON.parse(line); } catch { return undefined; }
    const t = d.tokens as Record<string, unknown> | undefined;
    const ts = typeof d.timestamp === "string" ? Date.parse(d.timestamp) : NaN;
    if (d.type !== "gemini" || !t || !Number.isFinite(ts)) return undefined;
    const cached = num(t.cached);
    return {
      key: `gemini:${typeof d.id === "string" ? d.id : file + ts}`, ts, folder, agent: "gemini",
      model: typeof d.model === "string" && d.model ? d.model : "gemini",
      tokens: { input: Math.max(0, num(t.input) - cached), output: num(t.output) + num(t.thoughts), cacheWrite: 0, cacheRead: cached, messages: 1 },
    };
  };
}

export function opencodeRow(id: string, data: string): UsageLine | undefined {
  let d: { role?: unknown; tokens?: Record<string, unknown> & { cache?: Record<string, unknown> }; modelID?: unknown; path?: { cwd?: unknown }; time?: { created?: unknown } };
  try { d = JSON.parse(data); } catch { return undefined; }
  const t = d.tokens;
  const ts = d.time?.created;
  if (d.role !== "assistant" || !t || typeof ts !== "number") return undefined;
  const tokens = { input: num(t.input), output: num(t.output) + num(t.reasoning), cacheWrite: num(t.cache?.write), cacheRead: num(t.cache?.read), messages: 1 };
  if (!tokens.input && !tokens.output && !tokens.cacheRead) return undefined;
  return { key: `opencode:${id}`, ts, agent: "opencode", model: typeof d.modelID === "string" && d.modelID ? d.modelID : "opencode", folder: typeof d.path?.cwd === "string" ? d.path.cwd : "", tokens };
}

async function opencodeLines(home: string, since: number, into: UsageLine[]): Promise<string | undefined> {
  const file = path.join(home, ".local", "share", "opencode", "opencode.db");
  try { await stat(file); } catch { return undefined; }
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare("select id, data from message where time_created >= ?").all(since) as { id: string; data: string }[];
      for (const r of rows) { const u = opencodeRow(r.id, r.data); if (u) into.push(u); }
    } finally { db.close(); }
    return file;
  } catch { return undefined; }
}

async function otherLines(home: string, since: number, into: UsageLine[], deadline: number): Promise<{ sources: string[]; partial: boolean }> {
  const sources: string[] = [];
  let partial = false;
  const codex = path.join(home, ".codex", "sessions");
  const codexFiles = await recentLogs(codex, since);
  if (codexFiles.length) sources.push(codex);
  for (const f of codexFiles) {
    if (Date.now() > deadline || !(await readLog(f, since, into, deadline, codexParser(f)))) { partial = true; break; }
  }
  const gtmp = path.join(home, ".gemini", "tmp");
  let projects: string[] = [];
  try { projects = await readdir(gtmp); } catch {  }
  let gemini = false;
  for (const p of projects) {
    const root = path.join(gtmp, p);
    const folder = (await readFile(path.join(root, ".project_root"), "utf8").catch(() => "")).trim();
    for (const f of await recentLogs(path.join(root, "chats"), since)) {
      gemini = true;
      if (Date.now() > deadline || !(await readLog(f, since, into, deadline, geminiParser(f, folder)))) { partial = true; break; }
    }
  }
  if (gemini) sources.push(gtmp);
  const oc = await opencodeLines(home, since, into);
  if (oc) sources.push(oc);
  return { sources, partial };
}

let cached: { at: number; report: UsageReport } | undefined;
let running: Promise<UsageReport> | undefined;

export function usageReport(home = os.homedir()): Promise<UsageReport> {
  if (cached && Date.now() - cached.at < CACHE_MS) return Promise.resolve(cached.report);
  running ??= (async () => {
    const now = Date.now();
    const since = now - WEEK_MS;
    const deadline = now + BUDGET_MS;
    const roots = await logRoots(home);
    const lines: UsageLine[] = [];
    let partial = false;
    for (const root of roots) {
      for (const file of await recentLogs(root, since)) {
        if (Date.now() > deadline || !(await readLog(file, since, lines, deadline))) { partial = true; break; }
      }
    }
    const other = await otherLines(home, since, lines, deadline);
    const tilde = (p: string) => (p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p);
    const report: UsageReport = { ...summarise(lines, now, home), sources: [...roots, ...other.sources].map(tilde), partial: partial || other.partial };
    cached = { at: Date.now(), report };
    return report;
  })().finally(() => { running = undefined; });
  return running;
}
