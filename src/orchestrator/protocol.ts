export type SessionStatus = "starting" | "running" | "exited";

export type AgentState = "working" | "idle" | "done" | "blocked";

export type Transport = "pty" | "acp";

export type AgentInfo = {
  id: string;
  name: string;
  transport: Transport;
  available: boolean;
  reason?: string;
  detail?: string;
  login?: string;
  hidden?: boolean;
  use?: string;
};

export type GitInfo = {
  repo: string;
  branch: string;
  worktree: string;
  base: string;
};

export type SpawnOptions = {
  agent?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  name?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
  parentId?: string;
  group?: string;
  git?: GitInfo;
  transport?: Transport;
  prompt?: string;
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
  group?: string;
  checks?: "passed" | "failed";
  git?: GitInfo;
  transport: Transport;
  title?: string;
  activeTurn?: boolean;
  error?: string;
  resumable?: boolean;
  attachedTo?: string;
  pinned?: boolean;
  snoozed?: number;
  mcpOff?: string[];
  browserOn?: boolean;
  panelOn?: boolean;
  prWatch?: boolean;
  archived?: boolean;
  task?: TaskInfo;
};

export type TaskLink = { of: string; kind: "delegate" | "review" | "handoff";  role?: string };
export type TaskInfo = TaskLink & { ask?: string; result?: string };

export type PlanLimit = { label: string; used: number;  resets?: string };
export type PlanUsage = { agent: string; name: string;  detail?: string; plan?: string; limits: PlanLimit[]; error?: string; at: number };

export type Role = {
  id: string;
  name: string;
  agent: string;
  model?: string;
  instructions?: string;
  when?: string;
};

export type Team = {
  review?: string;
  sendBack?: boolean;
  auto?: boolean;
};

export type Checks = {
  on: boolean;
  command?: string;
  rounds?: number;
  format?: string;
};

export type ToolContent =
  | { type: "text"; text: string }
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
  kind: string;
};

export type ThreadItemBody =
  | {
      kind: "message";
      role: "user" | "agent" | "thought";
      text: string;
      streaming: boolean;
      images?: number;
    }
  | {
      kind: "tool";
      title: string;
      toolKind: string;
      status: ToolStatus;
      detail: string;
      content: ToolContent[];
      diffStat?: { added: number; removed: number };
    }
  | { kind: "plan"; entries: PlanEntry[] }
  | {
      kind: "permission";
      title: string;
      toolId?: string;
      options: PermissionOption[];
      resolved?: string;
    }
  | { kind: "notice"; level: "info" | "error"; text: string };

export type ThreadItem = { id: string; rev: number; ts: number } & ThreadItemBody;

export type ConfigOption = {
  id: string;
  name: string;
  category?: string;
  currentValue: string;
  options: { value: string; name: string; description?: string }[];
};

export type QueuedMessage = { id: string; text: string;  images?: number };

export type PromptImage = { mime: string; data: string };

export type McpServer = {
  id: string;
  name: string;
  enabled: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
};

export type Settings = {
  defaultAgent?: string;
  textSize: "small" | "normal" | "large";
  theme: "dark" | "light";
  accent?: string;
  notify: { needsYou: boolean; done: boolean; push?: string };
  mcpServers: McpServer[];
  claudeAccount?: string;
  roles?: Role[];
  team?: Team;
  checks?: Checks;
  browser?: "off" | "auto" | "always";
  chrome?: boolean;
  prompts?: SavedPrompt[];
  titles?: "ai" | "first";
  fallback?: string;
  ui?: UiPrefs;
};

export type SavedPrompt = { name: string; body: string };

export type UiPrefs = {
  statusBar?: "slate" | "neutral";
  bubble?: "accent" | "neutral";
  chatWidth?: "narrow" | "normal" | "wide";
  font?: "inter" | "satoshi" | "system" | "mono" | "custom";
  fontName?: string;
  monoFont?: "paper" | "system" | "jetbrains" | "custom";
  monoFontName?: string;
  termFontSize?: number;
  sendKey?: "enter" | "mod-enter";
};

export type PresenceReport = { visible: boolean; sessionId?: string;  page?: string };

export type AgentCommand = { name: string; description?: string; hint?: string };

export type ThreadState = {
  activeTurn: boolean;
  configOptions: ConfigOption[];
  usage?: { used: number; size: number };
  error?: string;
  queued: QueuedMessage[];
  commands: AgentCommand[];
  prompt: { image: boolean };
};

export type ThreadResponse = { rev: number; items: ThreadItem[]; state: ThreadState };

export type PromptResult = { queued: boolean;  routed?: { role: string; sessionId: string } };

export type SearchMatch = { id: string; itemId: string; role: "user" | "agent"; snippet: string };

export type Request =
  | { id: string; type: "ping" }
  | { id: string; type: "spawn"; options: SpawnOptions }
  | { id: string; type: "list" }
  | { id: string; type: "logs"; sessionId: string; tail?: number; follow?: boolean }
  | { id: string; type: "ptyStream"; sessionId: string }
  | { id: string; type: "flag"; sessionId: string; pinned?: boolean; archived?: boolean; snoozed?: number | null }
  | { id: string; type: "mcpOff"; sessionId: string; off: string[] }
  | { id: string; type: "watchPr"; sessionId: string; on: boolean }
  | { id: string; type: "screen"; sessionId: string }
  | { id: string; type: "send"; sessionId: string; data: string; enter?: boolean }
  | { id: string; type: "kill"; sessionId: string; signal?: NodeJS.Signals }
  | { id: string; type: "resize"; sessionId: string; cols: number; rows: number }
  | { id: string; type: "report"; fromSessionId: string; text: string }
  | { id: string; type: "agents" }
  | { id: string; type: "thread"; sessionId: string; since?: number }
  | { id: string; type: "prompt"; sessionId: string; text: string; files?: string[]; images?: PromptImage[];  role?: string }
  | { id: string; type: "handoff"; sessionId: string; agent: string;  model?: string;  cwd?: string }
  | { id: string; type: "limits"; refresh?: boolean }
  | { id: string; type: "fork"; sessionId: string; model?: string; upTo?: string }
  | { id: string; type: "buildPlan"; sessionId: string; itemId: string; model?: string }
  | { id: string; type: "automations" }
  | { id: string; type: "automationSave"; automation: unknown }
  | { id: string; type: "automationRemove"; automationId: string }
  | { id: string; type: "automationRun"; automationId: string }
  | { id: string; type: "claudeHistory" }
  | { id: string; type: "importClaude"; sessionId: string }
  | { id: string; type: "terminal"; sessionId: string }
  | { id: string; type: "terminalNew"; sessionId: string }
  | { id: string; type: "getSettings" }
  | { id: string; type: "setSettings"; settings: unknown }
  | ({ id: string; type: "presence" } & PresenceReport)
  | { id: string; type: "testPush" }
  | { id: string; type: "panelCall"; sessionId: string; op: string; args?: unknown }
  | { id: string; type: "panelNext"; wait?: number }
  | { id: string; type: "panelResult"; callId: string; ok: boolean; data?: unknown }
  | { id: string; type: "threadPanel"; sessionId: string; on: boolean }
  | { id: string; type: "queue" }
  | { id: string; type: "queueAdd"; task: unknown }
  | { id: string; type: "queueRemove"; taskId: string }
  | { id: string; type: "queueMove"; taskId: string; by: number }
  | { id: string; type: "queueClear" }
  | { id: string; type: "queueRun"; on: boolean }
  | { id: string; type: "unqueue"; sessionId: string; queueId: string }
  | { id: string; type: "resume"; sessionId: string }
  | { id: string; type: "remove"; sessionId: string }
  | { id: string; type: "rename"; sessionId: string; name: string }
  | { id: string; type: "search"; query: string }
  | { id: string; type: "cancel"; sessionId: string }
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

export type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

export type RequestBody = DistributiveOmit<Request, "id">;

export function encodeLine(obj: unknown): string {
  return JSON.stringify(obj) + "\n";
}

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
    }
  }
  return { items, rest };
}
