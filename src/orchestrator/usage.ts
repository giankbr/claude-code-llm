import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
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

export type UsageLine = { key: string; ts: number; model: string; folder: string; tokens: Tokens };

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
  const models = new Map<string, Tokens>(), folders = new Map<string, Tokens>(), days = new Map<string, Tokens>();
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
    for (const [map, key] of [[models, l.model], [folders, l.folder || "(unknown)"]] as const) {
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

async function readLog(file: string, since: number, into: UsageLine[], deadline: number): Promise<boolean> {
  const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const line of rl) {
      if ((++n & 1023) === 0 && Date.now() > deadline) return false;
      const u = parseUsageLine(line);
      if (u && u.ts >= since) into.push(u);
    }
  } catch {  }
  finally { rl.close(); }
  return true;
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
    const tilde = (p: string) => (p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p);
    const report: UsageReport = { ...summarise(lines, now, home), sources: roots.map(tilde), partial };
    cached = { at: Date.now(), report };
    return report;
  })().finally(() => { running = undefined; });
  return running;
}
