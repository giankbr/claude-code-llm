import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export type Schedule =
  | { kind: "interval"; minutes: number }
  | { kind: "daily"; at: string };

export type Automation = {
  id: string;
  name: string;
  agent: string;
  cwd: string;
  prompt: string;
  schedule: Schedule;
  enabled: boolean;
  createdAt: number;
  lastRunAt?: number;
  lastThreadId?: string;
  lastError?: string;
};

export const AUTOMATIONS_MAX = 20;
export const INTERVAL_MIN = 15;
const PROMPT_MAX = 20_000;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

export function readSchedule(v: unknown): Schedule | undefined {
  if (!isObj(v)) return undefined;
  if (v.kind === "interval" && typeof v.minutes === "number" && Number.isFinite(v.minutes)) {
    return { kind: "interval", minutes: Math.min(Math.max(Math.round(v.minutes), INTERVAL_MIN), 7 * 24 * 60) };
  }
  if (v.kind === "daily" && typeof v.at === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.at)) return { kind: "daily", at: v.at };
  return undefined;
}

export function readAutomation(v: unknown, now: number): Automation | undefined {
  if (!isObj(v)) return undefined;
  const schedule = readSchedule(v.schedule);
  const id = text(v.id, 40), agent = text(v.agent, 80), cwd = text(v.cwd, 1000), prompt = text(v.prompt, PROMPT_MAX);
  if (!schedule || !/^[a-z0-9-]+$/.test(id) || !agent || !path.isAbsolute(cwd) || !prompt) return undefined;
  const a: Automation = {
    id, agent, cwd, prompt, schedule,
    name: text(v.name, 80) || prompt.split("\n")[0]!.slice(0, 60),
    enabled: v.enabled !== false,
    createdAt: typeof v.createdAt === "number" && v.createdAt > 0 ? v.createdAt : now,
  };
  if (typeof v.lastRunAt === "number" && v.lastRunAt > 0) a.lastRunAt = v.lastRunAt;
  if (typeof v.lastThreadId === "string" && v.lastThreadId) a.lastThreadId = v.lastThreadId;
  if (typeof v.lastError === "string" && v.lastError) a.lastError = v.lastError.slice(0, 300);
  return a;
}

export function nextRun(a: Pick<Automation, "schedule" | "createdAt" | "lastRunAt">, now: number): number {
  if (a.schedule.kind === "interval") return Math.max(a.lastRunAt ?? 0, a.createdAt) + a.schedule.minutes * 60_000;
  const [h, m] = a.schedule.at.split(":").map(Number) as [number, number];
  const today = new Date(now);
  today.setHours(h, m, 0, 0);
  const slot = today.getTime();
  if ((a.lastRunAt ?? 0) < slot && a.createdAt <= slot) return slot;
  const tomorrow = new Date(slot);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return tomorrow.getTime();
}

export const isDue = (a: Automation, now: number): boolean => a.enabled && nextRun(a, now) <= now;

export class AutomationStore {
  private list: Automation[] = [];
  private readonly file: string;
  private readonly now: () => number;

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    try {
      const raw = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown) : [];
      this.list = (Array.isArray(raw) ? raw : []).flatMap((v) => readAutomation(v, now()) ?? []).slice(0, AUTOMATIONS_MAX);
    } catch {  }
  }

  all(): Automation[] { return this.list.map((a) => ({ ...a })); }
  get(id: string): Automation | undefined { return this.list.find((a) => a.id === id); }

  save(input: unknown): Automation {
    const wanted = readAutomation(isObj(input) && !input.id ? { ...input, id: `a${this.now().toString(36)}` } : input, this.now());
    if (!wanted) throw new Error("An automation needs an agent, a folder, a prompt and a schedule.");
    const had = this.get(wanted.id);
    const next: Automation = { ...wanted, createdAt: had?.createdAt ?? this.now(), lastRunAt: had?.lastRunAt, lastThreadId: had?.lastThreadId, lastError: had?.lastError };
    if (had && ((!had.enabled && next.enabled) || JSON.stringify(had.schedule) !== JSON.stringify(next.schedule))) next.createdAt = this.now();
    if (!had && this.list.length >= AUTOMATIONS_MAX) throw new Error(`There can be at most ${AUTOMATIONS_MAX} automations.`);
    this.list = had ? this.list.map((a) => (a.id === next.id ? next : a)) : [...this.list, next];
    this.write();
    return { ...next };
  }

  remove(id: string): void {
    this.list = this.list.filter((a) => a.id !== id);
    this.write();
  }

  ran(id: string, result: { threadId?: string; error?: string }): void {
    const a = this.get(id);
    if (!a) return;
    a.lastRunAt = this.now();
    if (result.threadId) a.lastThreadId = result.threadId;
    a.lastError = result.error || undefined;
    this.write();
  }

  private write(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.list, null, 2));
    } catch {  }
  }
}
