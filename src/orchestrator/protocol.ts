/** Wire protocol between the `maestro` client and the daemon (NDJSON over a unix socket). */

export type SessionStatus = "starting" | "running" | "exited";

/** Self-reported agent state via the OSC 7501 status protocol (Herdr-style). */
export type AgentState = "working" | "idle" | "done" | "blocked";

/** How the daemon talks to a session: a terminal (PTY) or structured messages (ACP). */
export type Transport = "pty" | "acp";

/** One entry of the agent catalog (see CONTRACT.md). */
export type AgentInfo = {
  id: string;
  name: string;
  transport: Transport;
  available: boolean;
  /** Why it is not available, e.g. "opencode is not installed". */
  reason?: string;
};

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
  /** Default "pty". */
  transport?: Transport;
  /** First message. For ACP it is sent as soon as the session is ready. */
  prompt?: string;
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
  transport: Transport;
  /** Agent-provided title, when it sends one. */
  title?: string;
  /** acp: a prompt is running. */
  activeTurn?: boolean;
  /** acp: why the session cannot continue (launch failed, not signed in, crashed). */
  error?: string;
  /** acp: the agent is not running but can be started again (dormant after a restart, killed, crashed). */
  resumable?: boolean;
};

export type ToolContent =
  /** Capped at 20,000 chars; ends with "…" when cut. */
  | { type: "text"; text: string }
  /** Each side capped at 100,000 chars. */
  | { type: "diff"; path: string; oldText: string; newText: string };

export type ToolStatus = "pending" | "in_progress" | "completed" | "failed";
export type PlanEntry = {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: string;
};
export type PermissionOption = {
  optionId: string;
  name: string;
  /** "allow_once" | "allow_always" | "reject_once" | "reject_always", or an agent-specific kind. */
  kind: string;
};

export type ThreadItemBody =
  | { kind: "message"; role: "user" | "agent" | "thought"; text: string; streaming: boolean }
  | {
      kind: "tool";
      title: string;
      /** ACP ToolKind: read|edit|delete|move|search|execute|think|fetch|switch_mode|other */
      toolKind: string;
      status: ToolStatus;
      /** One line: first location path, or the command, else "". */
      detail: string;
      content: ToolContent[];
      diffStat?: { added: number; removed: number };
    }
  | { kind: "plan"; entries: PlanEntry[] }
  | {
      kind: "permission";
      title: string;
      /** Item id of the tool this is about. */
      toolId?: string;
      options: PermissionOption[];
      /** Chosen optionId, or "cancelled". */
      resolved?: string;
    }
  | { kind: "notice"; level: "info" | "error"; text: string };

/** One entry of a session's thread. `rev` is the session revision of its last change. */
export type ThreadItem = { id: string; rev: number; ts: number } & ThreadItemBody;

export type ConfigOption = {
  id: string;
  name: string;
  /** "model" | "mode" | "thought_level" | ... */
  category?: string;
  currentValue: string;
  options: { value: string; name: string; description?: string }[];
};

/** A message waiting for the running turn to end. */
export type QueuedMessage = { id: string; text: string };

/** A slash command the agent offers; sent as a prompt whose text starts with `/name`. */
export type AgentCommand = { name: string; description?: string; hint?: string };

export type ThreadState = {
  activeTurn: boolean;
  /** Select options only. */
  configOptions: ConfigOption[];
  usage?: { used: number; size: number };
  error?: string;
  /** Oldest first. */
  queued: QueuedMessage[];
  /** From the agent's available_commands_update, at most 300. */
  commands: AgentCommand[];
};

export type ThreadResponse = { rev: number; items: ThreadItem[]; state: ThreadState };

/** What a `prompt` request resolves with. */
export type PromptResult = { queued: boolean };

/** One hit of the message search. `id` is the session id. */
export type SearchMatch = { id: string; itemId: string; role: "user" | "agent"; snippet: string };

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
  /** → AgentInfo[] */
  | { id: string; type: "agents" }
  /** → ThreadResponse (items with rev > since; all when since is 0/absent). */
  | { id: string; type: "thread"; sessionId: string; since?: number }
  /**
   * Starts a turn, or queues the message while one runs (→ PromptResult). Resolves when
   * accepted, not when the turn ends. `files`: paths relative to the working folder.
   */
  | { id: string; type: "prompt"; sessionId: string; text: string; files?: string[] }
  /** Remove one queued message. */
  | { id: string; type: "unqueue"; sessionId: string; queueId: string }
  /** Wake a resumable session without sending anything. */
  | { id: string; type: "resume"; sessionId: string }
  /** End the session if it runs and delete it for good, including its file. */
  | { id: string; type: "remove"; sessionId: string }
  /** Set `name` (1–120 chars after trimming). */
  | { id: string; type: "rename"; sessionId: string; name: string }
  /** → SearchMatch[] over the messages of every structured thread. */
  | { id: string; type: "search"; query: string }
  | { id: string; type: "cancel"; sessionId: string }
  /** requestId = the permission item's id; optionId null = cancel. */
  | { id: string; type: "permission"; sessionId: string; requestId: string; optionId: string | null }
  | { id: string; type: "setConfig"; sessionId: string; configId: string; value: string }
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
