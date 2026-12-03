/**
 * Structured sessions on disk, so threads survive a daemon restart (see
 * CONTRACT.md, "Threads survive a daemon restart").
 *
 *   <dir>/<session id>.json   one session: metadata, the agent's own session id, its thread
 *   <dir>/index.json          a summary of all of them (derived; rebuilt on every start)
 *
 * The session files are the truth: loading scans the folder, so a missing or
 * broken index loses nothing. Every write goes to a temp file first and is
 * then renamed over the target, so a reader never sees half a file. Writes of
 * one session run one after another, in the order they were asked for.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { GitInfo, TaskLink } from "../protocol.ts";
import type { ThreadData } from "./thread.ts";

export const STORE_VERSION = 1;
export const DEBOUNCE_MS = 500;

const ID = /^t\d+$/;

export type StoredMeta = {
  id: string;
  agent: string;
  /** The launch command last used. */
  command: string;
  args: string[];
  /** True when the session was started with a raw command instead of a catalog agent. */
  custom?: boolean;
  cwd: string;
  name?: string;
  /** The user renamed the thread, so `name` is shown instead of the agent's title. */
  renamed?: boolean;
  /** The user pinned/archived the thread. */
  pinned?: boolean;
  /** Ids of the user's MCP servers this thread does not get. */
  mcpOff?: string[];
  /** The pull request is watched; what the watch has seen. */
  prWatch?: { failed: string[]; since: number };
  archived?: boolean;
  parentId?: string;
  git?: GitInfo;
  createdAt: number;
  lastDataAt?: number;
  exitCode?: number;
  task?: TaskLink;
  /** Text still to be put in front of the next message sent to the agent. */
  preface?: string;
};

/** One session file. */
export type StoredSession = {
  version: typeof STORE_VERSION;
  meta: StoredMeta;
  /** The agent's own id for the session; absent when it never got one. */
  acpSessionId?: string;
  thread: ThreadData;
};

/** A session file as read: the thread is checked by `Thread.restore`, not here. */
export type LoadedSession = { meta: StoredMeta; acpSessionId?: string; thread: unknown };

type IndexEntry = { id: string; agent: string; name?: string; title?: string; cwd: string; createdAt: number };

export type StoreOptions = {
  /** How long after a change the session is written. */
  debounceMs?: number;
  log?: (line: string) => void;
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function readGit(raw: unknown): GitInfo | undefined {
  if (!isObj(raw)) return undefined;
  const { repo, branch, worktree, base } = raw;
  if (typeof repo !== "string" || typeof branch !== "string" || typeof worktree !== "string" || typeof base !== "string") return undefined;
  return { repo, branch, worktree, base };
}

/** A parsed session file as a `LoadedSession`. Throws with the reason when it is not one. */
export function readStored(raw: unknown, expectedId?: string): LoadedSession {
  if (!isObj(raw)) throw new Error("not an object");
  if (raw.version !== STORE_VERSION) throw new Error(`unknown version ${JSON.stringify(raw.version)}`);
  const m = raw.meta;
  if (!isObj(m)) throw new Error("no metadata");
  if (typeof m.id !== "string" || !ID.test(m.id)) throw new Error("bad session id");
  if (expectedId !== undefined && m.id !== expectedId) throw new Error(`it holds session ${m.id}`);
  if (typeof m.agent !== "string" || !m.agent) throw new Error("no agent");
  if (typeof m.command !== "string" || !m.command) throw new Error("no command");
  if (typeof m.cwd !== "string" || !path.isAbsolute(m.cwd)) throw new Error("bad working folder");
  if (!isObj(raw.thread)) throw new Error("no thread");
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  const meta: StoredMeta = {
    id: m.id,
    agent: m.agent,
    command: m.command,
    args: Array.isArray(m.args) ? m.args.filter((a): a is string => typeof a === "string") : [],
    cwd: m.cwd,
    createdAt: finite(m.createdAt) ? m.createdAt : 0,
  };
  if (m.custom === true) meta.custom = true;
  if (typeof m.name === "string" && m.name) meta.name = m.name;
  if (m.renamed === true) meta.renamed = true;
  if (m.pinned === true) meta.pinned = true;
  if (m.prWatch && typeof m.prWatch === "object") {
    const w = m.prWatch as Record<string, unknown>;
    meta.prWatch = { failed: Array.isArray(w.failed) ? w.failed.filter((x): x is string => typeof x === "string") : [], since: typeof w.since === "number" ? w.since : 0 };
  }
  if (Array.isArray(m.mcpOff)) { const off = m.mcpOff.filter((x): x is string => typeof x === "string" && !!x); if (off.length) meta.mcpOff = off; }
  if (m.archived === true) meta.archived = true;
  if (typeof m.parentId === "string" && m.parentId) meta.parentId = m.parentId;
  const git = readGit(m.git);
  if (git) meta.git = git;
  if (finite(m.lastDataAt)) meta.lastDataAt = m.lastDataAt;
  if (finite(m.exitCode)) meta.exitCode = m.exitCode;
  if (isObj(m.task) && typeof m.task.of === "string" && ID.test(m.task.of) && (m.task.kind === "delegate" || m.task.kind === "review" || m.task.kind === "handoff")) {
    meta.task = { of: m.task.of, kind: m.task.kind };
    if (typeof m.task.role === "string" && m.task.role) meta.task.role = m.task.role;
  }
  if (typeof m.preface === "string" && m.preface) meta.preface = m.preface;
  const loaded: LoadedSession = { meta, thread: raw.thread };
  if (typeof raw.acpSessionId === "string" && raw.acpSessionId) loaded.acpSessionId = raw.acpSessionId;
  return loaded;
}

const idNumber = (id: string): number => Number(id.slice(1));

export class ThreadStore {
  private readonly dir: string;
  private readonly source: (id: string) => StoredSession | undefined;
  private readonly debounceMs: number;
  private readonly log: (line: string) => void;

  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** The last write (or removal) of each session; the next one waits for it. */
  private readonly chains = new Map<string, Promise<void>>();
  /** Removed sessions. Ids are never reused, so a late change must not bring the file back. */
  private readonly gone = new Set<string>();
  private readonly index = new Map<string, IndexEntry>();
  private indexChain: Promise<void> = Promise.resolve();
  private indexWritten = "";
  private tmpSeq = 0;
  /**
   * The highest session number among the files `load()` saw, including files it
   * skipped: a new session must never get the id (and so the file) of one of them.
   */
  highestId = 0;

  /** `source` returns what to write for a session right now, or undefined when there is nothing to keep. */
  constructor(dir: string, source: (id: string) => StoredSession | undefined, options: StoreOptions = {}) {
    this.dir = dir;
    this.source = source;
    this.debounceMs = options.debounceMs ?? DEBOUNCE_MS;
    // eslint-disable-next-line no-console
    this.log = options.log ?? ((line) => console.error(line));
  }

  private file(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  /**
   * Read every session file, oldest session first. A file that cannot be used
   * is skipped with a log line and left where it is. Leftover temp files of a
   * daemon that died while writing are deleted. Synchronous: it runs once,
   * before the daemon serves anything.
   */
  load(): LoadedSession[] {
    let names: string[];
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      names = readdirSync(this.dir);
    } catch (err) {
      this.log(`[podyum] cannot read ${this.dir}: ${err instanceof Error ? err.message : err}`);
      return [];
    }
    const out: LoadedSession[] = [];
    for (const name of names) {
      const file = path.join(this.dir, name);
      if (name.endsWith(".tmp")) {
        rmSync(file, { force: true });
        continue;
      }
      if (!name.endsWith(".json") || name === "index.json") continue;
      const id = name.slice(0, -".json".length);
      try {
        if (!ID.test(id)) throw new Error("not a session file");
        this.highestId = Math.max(this.highestId, idNumber(id));
        out.push(readStored(JSON.parse(readFileSync(file, "utf8")), id));
      } catch (err) {
        this.log(`[podyum] skipped thread file ${file}: ${err instanceof Error ? err.message : err}`);
      }
    }
    return out.sort((a, b) => idNumber(a.meta.id) - idNumber(b.meta.id));
  }

  /** Write the session about `debounceMs` from now. Changes until then go into the same write. */
  schedule(id: string): void {
    if (this.gone.has(id) || this.timers.has(id)) return;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.write(id);
    }, this.debounceMs);
    timer.unref();
    this.timers.set(id, timer);
  }

  /** Write the session now (after any write of it already under way). */
  flush(id: string): Promise<void> {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    return this.write(id);
  }

  /** Write every session that has a write pending, and wait for all writes to finish. */
  async flushAll(ids: Iterable<string> = []): Promise<void> {
    const all = new Set<string>([...ids, ...this.timers.keys()]);
    await Promise.all([...all].map((id) => this.flush(id)));
    await Promise.all([...this.chains.values()]);
    await this.indexChain;
  }

  /** Delete the session for good. A write that is pending or under way does not bring it back. */
  remove(id: string): Promise<void> {
    this.gone.add(id);
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    return this.chain(id, async () => {
      await rm(this.file(id), { force: true });
      this.index.delete(id);
      await this.writeIndex();
    });
  }

  /** True while the session has a write scheduled or running (for tests). */
  pending(id: string): boolean {
    return this.timers.has(id);
  }

  private chain(id: string, job: () => Promise<void>): Promise<void> {
    const next = (this.chains.get(id) ?? Promise.resolve()).then(job).catch((err) => {
      this.log(`[podyum] could not save thread ${id}: ${err instanceof Error ? err.message : err}`);
    });
    this.chains.set(id, next);
    void next.then(() => {
      if (this.chains.get(id) === next) this.chains.delete(id);
    });
    return next;
  }

  private write(id: string): Promise<void> {
    if (this.gone.has(id)) return this.chains.get(id) ?? Promise.resolve();
    return this.chain(id, async () => {
      if (this.gone.has(id)) return;
      const record = this.source(id);
      if (!record) return;
      // Turned into text at once: the record shares the live thread.
      const text = JSON.stringify(record);
      const entry: IndexEntry = { id, agent: record.meta.agent, cwd: record.meta.cwd, createdAt: record.meta.createdAt };
      if (record.meta.name) entry.name = record.meta.name;
      if (record.thread.title) entry.title = record.thread.title;
      await this.atomicWrite(this.file(id), text);
      if (this.gone.has(id)) {
        // Removed while the write ran; the removal queued behind this deletes the file.
        return;
      }
      this.index.set(id, entry);
      await this.writeIndex();
    });
  }

  private writeIndex(): Promise<void> {
    const job = async () => {
      const sessions = [...this.index.values()].sort((a, b) => idNumber(a.id) - idNumber(b.id));
      const text = JSON.stringify({ version: STORE_VERSION, sessions });
      if (text === this.indexWritten) return;
      await this.atomicWrite(path.join(this.dir, "index.json"), text);
      this.indexWritten = text;
    };
    this.indexChain = this.indexChain.then(job).catch((err) => {
      this.log(`[podyum] could not save the thread index: ${err instanceof Error ? err.message : err}`);
    });
    return this.indexChain;
  }

  private async atomicWrite(file: string, text: string): Promise<void> {
    const tmp = `${file}.${process.pid}.${++this.tmpSeq}.tmp`;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(tmp, text, { mode: 0o600 });
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }
}
