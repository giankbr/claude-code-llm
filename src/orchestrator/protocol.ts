/** Wire protocol between the `maestro` client and the daemon (NDJSON over a unix socket). */

export type SessionStatus = "starting" | "running" | "exited";

/** Self-reported agent state via the OSC 7501 status protocol (Herdr-style). */
export type AgentState = "working" | "idle" | "done" | "blocked";

/** Per-session git worktree + branch (T3 "every thread on its own branch"). */
export type GitInfo = {
  repo: string;
  branch: string;
  worktree: string;
  base: string;
};

export type SpawnOptions = {
  /** Preset name (claude, codex, opencode, bash, maestro) OR omitted when `command` is given. */
  agent?: string;
  /** Raw command; overrides preset. */
  command?: string;
  args?: string[];
  cwd?: string;
  /** Human label for the session. */
  name?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
  /** Parent session id — set when one agent spawns another. */
  parentId?: string;
  /** Dedicated git worktree/branch, when the session was spawned with --branch. */
  git?: GitInfo;
};

export type SessionMeta = {
  id: string;
  agent: string;
  command: string;
  args: string[];
  cwd: string;
  name?: string;
  status: SessionStatus;
  agentState?: AgentState;
  exitCode?: number;
  pid?: number;
  createdAt: number;
  lastDataAt?: number;
  parentId?: string;
  git?: GitInfo;
};

export type Request =
  | { id: string; type: "ping" }
  | { id: string; type: "spawn"; options: SpawnOptions }
  | { id: string; type: "list" }
  | { id: string; type: "logs"; sessionId: string; tail?: number; follow?: boolean }
  /** Faithfully rendered current screen (emulator), for previews. */
  | { id: string; type: "screen"; sessionId: string }
  | { id: string; type: "send"; sessionId: string; data: string; enter?: boolean }
  | { id: string; type: "kill"; sessionId: string; signal?: NodeJS.Signals }
  | { id: string; type: "resize"; sessionId: string; cols: number; rows: number }
  /** Deliver a child's report into its parent session's input. */
  | { id: string; type: "report"; fromSessionId: string; text: string }
  | { id: string; type: "shutdown" };

export type Response =
  | { id: string; ok: true; data?: unknown }
  | { id: string; ok: false; error: string };

export type Event =
  | { event: "data"; sessionId: string; chunk: string }
  | { event: "exit"; sessionId: string; exitCode: number }
  | { event: "status"; sessionId: string; status: SessionStatus };

export type Incoming = Response | Event;

/** Omit that distributes over a union, preserving each variant's own keys. */
export type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

/** A request without its correlation id — the client fills `id` in. */
export type RequestBody = DistributiveOmit<Request, "id">;

export function encodeLine(obj: unknown): string {
  return JSON.stringify(obj) + "\n";
}

/** Split a growing buffer into complete NDJSON objects; returns parsed objects + the remainder. */
export function drainLines<T>(buffer: string): { items: T[]; rest: string } {
  const items: T[] = [];
  let rest = buffer;
  let nl: number;
  while ((nl = rest.indexOf("\n")) !== -1) {
    const line = rest.slice(0, nl);
    rest = rest.slice(nl + 1);
    if (!line.trim()) continue;
    try {
      items.push(JSON.parse(line) as T);
    } catch {
      // drop malformed line
    }
  }
  return { items, rest };
}
