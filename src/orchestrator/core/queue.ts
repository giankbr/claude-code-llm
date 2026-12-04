import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type QueueStatus = "waiting" | "running" | "done" | "failed" | "stopped";
export type QueueTask = { id: string; text: string; agent: string; cwd: string; worktree?: boolean; status: QueueStatus; threadId?: string; error?: string; addedAt: number; endedAt?: number };
export type QueueState = { running: boolean; tasks: QueueTask[] };

export const QUEUE_MAX = 50;
const TEXT_MAX = 20_000;

export class QueueStore {
  private state: QueueState;
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
    this.state = this.read();
    for (const t of this.state.tasks) if (t.status === "running" && !t.threadId) t.status = "waiting";
  }

  private read(): QueueState {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<QueueState>;
      const tasks = Array.isArray(raw.tasks) ? raw.tasks.filter((t): t is QueueTask => !!t && typeof t.id === "string" && typeof t.text === "string" && typeof t.agent === "string" && typeof t.cwd === "string") : [];
      return { running: raw.running === true, tasks };
    } catch {
      return { running: false, tasks: [] };
    }
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n");
    renameSync(tmp, this.file);
  }

  get(): QueueState {
    return { running: this.state.running, tasks: this.state.tasks.map((t) => ({ ...t })) };
  }

  add(input: unknown): QueueTask {
    const b = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    const text = typeof b.text === "string" ? b.text.trim() : "";
    if (!text) throw new Error("The task is empty.");
    if (text.length > TEXT_MAX) throw new Error(`A task can be at most ${TEXT_MAX} characters.`);
    if (typeof b.agent !== "string" || !b.agent) throw new Error("Pick an agent.");
    const raw = typeof b.cwd === "string" && b.cwd.trim() ? b.cwd.trim().replace(/^~(?=\/|$)/, os.homedir()) : os.homedir();
    const cwd = path.resolve(raw);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`Folder not found: ${cwd}`);
    if (this.state.tasks.filter((t) => t.status === "waiting").length >= QUEUE_MAX) throw new Error(`The queue holds at most ${QUEUE_MAX} waiting tasks.`);
    const task: QueueTask = { id: randomUUID().slice(0, 8), text, agent: b.agent, cwd, ...(b.worktree === true ? { worktree: true } : {}), status: "waiting", addedAt: Date.now() };
    this.state.tasks.push(task);
    this.save();
    return task;
  }

  remove(id: string): void {
    const t = this.state.tasks.find((x) => x.id === id);
    if (t?.status === "running") throw new Error("That task is running. Stop its thread first.");
    this.state.tasks = this.state.tasks.filter((x) => x.id !== id);
    this.save();
  }

  move(id: string, by: number): void {
    const list = this.state.tasks;
    const at = list.findIndex((x) => x.id === id);
    const to = at + by;
    if (at < 0 || to < 0 || to >= list.length) return;
    [list[at], list[to]] = [list[to]!, list[at]!];
    this.save();
  }

  clear(): void {
    this.state.tasks = this.state.tasks.filter((t) => t.status === "waiting" || t.status === "running");
    this.save();
  }

  setRunning(on: boolean): void {
    this.state.running = on;
    this.save();
  }

  update(id: string, patch: Partial<QueueTask>): void {
    const t = this.state.tasks.find((x) => x.id === id);
    if (!t) return;
    Object.assign(t, patch);
    this.save();
  }

  current(): QueueTask | undefined {
    return this.state.tasks.find((t) => t.status === "running");
  }

  next(): QueueTask | undefined {
    return this.state.tasks.find((t) => t.status === "waiting");
  }

  get running(): boolean {
    return this.state.running;
  }
}
