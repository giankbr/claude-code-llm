/** Wire protocol between the `podyum` client and the daemon (NDJSON over a unix socket). */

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
  /** What tells this entry apart from its siblings, e.g. the signed-in account of a Claude profile. */
  detail?: string;
  /** Terminal command that signs this entry in, when it differs from the agent's usual one. */
  login?: string;
  /** A Claude account that is not used because `Settings.claudeAccount` names another; `use` is that one's id. */
  hidden?: boolean;
  use?: string;
};

/** Per-session git worktree + branch (T3 "every thread on its own branch"). */
export type GitInfo = {
  repo: string;
  branch: string;
  worktree: string;
  base: string;
};

export type SpawnOptions = {
  /** Preset name (claude, codex, opencode, bash, podyum) OR omitted when `command` is given. */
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
  /**
   * A session id. A PTY session with it is a helper terminal of that thread: it
   * starts in the thread's working folder, sends no exit notice and ends with the thread.
   */
  attachedTo?: string;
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
  /** pty: this is the helper terminal of that thread; clients list it under the thread, not as a thread. */
  attachedTo?: string;
  /** The user pinned this thread (clients show it first). */
  pinned?: boolean;
  /** Ids of the user's MCP servers this thread does not get. */
  mcpOff?: string[];
  /** The thread's pull request is watched. */
  prWatch?: boolean;
  /** The user archived this thread; clients hide it until a new message un-archives it. */
  archived?: boolean;
  /** acp: this session works for, or continues, another thread. */
  task?: TaskInfo;
};

/**
 * Why a structured session exists besides being a thread of its own.
 * "delegate" and "review" sessions do one job for the thread `of` and are shown
 * inside it; a "handoff" session is a thread that continues `of` with another agent.
 */
export type TaskLink = { of: string; kind: "delegate" | "review" | "handoff"; /** Role id, for delegate and review. */ role?: string };
/** A `TaskLink` as listed: with what was asked and the answer so far (both shortened). */
export type TaskInfo = TaskLink & { ask?: string; result?: string };

/** One limit of a subscription: how much of it is used, in percent. */
export type PlanLimit = { label: string; used: number; /** When it starts over, as the agent words it. */ resets?: string };
/** The plan limits of one Claude account (catalog agent). */
export type PlanUsage = { agent: string; name: string; /** The signed-in account. */ detail?: string; plan?: string; limits: PlanLimit[]; error?: string; at: number };

/** A named job an agent does for a thread, e.g. "Reviewer" on codex. */
export type Role = {
  /** Lowercase slug, unique; `@id` at the start of a message sends it to this role. */
  id: string;
  name: string;
  /** Catalog agent id. */
  agent: string;
  /** Model to select when the role starts: a value or a part of a name the agent offers. */
  model?: string;
  /** What the role is told before its task. */
  instructions?: string;
  /** Comma-separated words; a message containing one is sent to this role when routing is automatic. */
  when?: string;
};

/** How roles work together in a thread. */
export type Team = {
  /** Role id that reviews every turn that changed files. */
  review?: string;
  /** Send the review back to the thread's agent (one round). Default true. */
  sendBack?: boolean;
  /** Pick a role for each message from the roles' `when` words. */
  auto?: boolean;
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
  | {
      kind: "message";
      role: "user" | "agent" | "thought";
      text: string;
      streaming: boolean;
      /** user: how many images were attached. The image data is not kept. */
      images?: number;
    }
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
export type QueuedMessage = { id: string; text: string; /** How many images wait with it (memory only). */ images?: number };

/** An image attached to a prompt: base64 without a data-URL prefix. */
export type PromptImage = { mime: string; data: string };

/** A stdio MCP server the user configured. `env` values are stored as written, in plain text. */
export type McpServer = {
  id: string;
  name: string;
  enabled: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
};

/** `<state dir>/settings.json` (see settings.ts). */
export type Settings = {
  /** Preselected in the launcher. */
  defaultAgent?: string;
  textSize: "small" | "normal" | "large";
  theme: "dark" | "light";
  /** Accent colour as `#rrggbb`; absent means the default blue. */
  accent?: string;
  notify: { needsYou: boolean; done: boolean };
  mcpServers: McpServer[];
  /** Agent id of the only Claude account to use (e.g. "claude2"). Absent: every account found is offered. */
  claudeAccount?: string;
  /** Absent when there are none. */
  roles?: Role[];
  team?: Team;
  /** Look-and-feel choices of the GUI. Every key is optional; an absent key means the default. */
  ui?: UiPrefs;
};

/** GUI preferences. The daemon only stores and validates them; the page gives them meaning. */
export type UiPrefs = {
  /** Status bar fill: the slate slab (default) or the same neutral as the page. */
  statusBar?: "slate" | "neutral";
  /** The user's message bubble: tinted with the accent (default) or plain grey. */
  bubble?: "accent" | "neutral";
  /** Width of the chat column. Default "normal". */
  chatWidth?: "narrow" | "normal" | "wide";
  /** Interface typeface: bundled Inter (default), the system face, or the monospace face. */
  font?: "inter" | "system" | "mono" | "custom";
  /** The installed family used when `font` is "custom". */
  fontName?: string;
  /** Code and terminal typeface: bundled Paper Mono (default), the system monospace, or JetBrains Mono when installed. */
  monoFont?: "paper" | "system" | "jetbrains" | "custom";
  /** The installed family used when `monoFont` is "custom". */
  monoFontName?: string;
  /** Terminal font size in px, 10 to 18. Default 12.5. */
  termFontSize?: number;
  /** What sends a message: Enter (default) or Cmd/Ctrl+Enter. */
  sendKey?: "enter" | "mod-enter";
};

/** A page reports whether it is in front and which thread it shows; valid for 20 seconds. */
export type PresenceReport = { visible: boolean; sessionId?: string; /** Tells pages apart when several are open. */ page?: string };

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
  /** What the agent accepts in a prompt (from its `promptCapabilities`; false until known). */
  prompt: { image: boolean };
};

export type ThreadResponse = { rev: number; items: ThreadItem[]; state: ThreadState };

/** What a `prompt` request resolves with. */
export type PromptResult = { queued: boolean; /** The message went to a role instead: its id and the session doing it. */ routed?: { role: string; sessionId: string } };

/** One hit of the message search. `id` is the session id. */
export type SearchMatch = { id: string; itemId: string; role: "user" | "agent"; snippet: string };

export type Request =
  | { id: string; type: "ping" }
  | { id: string; type: "spawn"; options: SpawnOptions }
  | { id: string; type: "list" }
  | { id: string; type: "logs"; sessionId: string; tail?: number; follow?: boolean }
  /**
   * Live view of a PTY session for a terminal emulator in the page. Answers with
   * the screen snapshot (`{ d, cols, rows }`), then streams `data`/`exit` events.
   */
  | { id: string; type: "ptyStream"; sessionId: string }
  /** Set a thread's pin/archive flags (ACP: stored; PTY: for the life of the session). */
  | { id: string; type: "flag"; sessionId: string; pinned?: boolean; archived?: boolean }
  /** The ids of the user's MCP servers this thread goes without. */
  | { id: string; type: "mcpOff"; sessionId: string; off: string[] }
  /** Watch the thread's pull request: the agent is told when a check fails or someone comments. */
  | { id: string; type: "watchPr"; sessionId: string; on: boolean }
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
  | { id: string; type: "prompt"; sessionId: string; text: string; files?: string[]; images?: PromptImage[]; /** A role id, or "auto" to let the roles' `when` words decide. */ role?: string }
  /** Continue a thread with another agent: a new thread in the same folder that is handed the conversation. */
  | { id: string; type: "handoff"; sessionId: string; agent: string; /** Model to select in the new thread. */ model?: string; /** Folder the new thread works in, when it is not the old one. */ cwd?: string }
  /** Plan limits of every Claude account, asked from the agents themselves. Kept for three minutes unless `refresh`. */
  | { id: string; type: "limits"; refresh?: boolean }
  /** A second thread that starts from this one's conversation; the first goes on. */
  | { id: string; type: "fork"; sessionId: string; model?: string }
  /** Scheduled prompts: list, add or change (no `id` adds), remove, and start one now. */
  | { id: string; type: "automations" }
  | { id: string; type: "automationSave"; automation: unknown }
  | { id: string; type: "automationRemove"; automationId: string }
  | { id: string; type: "automationRun"; automationId: string }
  /** Recent conversations of the Claude CLI on this machine. */
  | { id: string; type: "claudeHistory" }
  /** Bring one of them in as a thread. `sessionId` is the Claude CLI's id of the conversation. */
  | { id: string; type: "importClaude"; sessionId: string }
  /** → SessionMeta of the thread's helper terminal: the running one, else a new shell. */
  | { id: string; type: "terminal"; sessionId: string }
  /** → SessionMeta of a brand-new helper terminal for the thread (always a new shell). */
  | { id: string; type: "terminalNew"; sessionId: string }
  /** → Settings */
  | { id: string; type: "getSettings" }
  /** Merge a partial `Settings`, validate, save. → the new Settings */
  | { id: string; type: "setSettings"; settings: unknown }
  | ({ id: string; type: "presence" } & PresenceReport)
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
