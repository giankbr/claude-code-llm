export type AgentInfo = { id: string; name: string; transport: "acp" | "pty"; available: boolean; reason?: string; detail?: string; login?: string; hidden?: boolean; use?: string };

export type SessionMeta = {
  id: string;
  panelOn?: boolean;
  group?: string;
  checks?: "passed" | "failed";
  name?: string;
  title?: string;
  agent?: string;
  transport: "pty" | "acp";
  status: "starting" | "running" | "exited";
  agentState?: "idle" | "working" | "blocked";
  cwd?: string;
  resumable?: boolean;
  pinned?: boolean;
  snoozed?: number;
  mcpOff?: string[];
  prWatch?: boolean;
  archived?: boolean;
  attachedTo?: string;
  activeTurn?: boolean;
  error?: string;
  ts?: number;
  createdAt?: number;
  git?: { worktree?: string; base?: string };
  task?: { of: string; kind: "delegate" | "review" | "handoff"; role?: string; ask?: string; result?: string };
};
export type PromptImage = { mime: string; data: string };

export type ShareView = { on: boolean; live: boolean; port: number; error?: string; links: { label: string; url: string }[] };

export type Schedule = { kind: "interval"; minutes: number } | { kind: "daily"; at: string };
export type Automation = { id: string; name: string; agent: string; cwd: string; prompt: string; schedule: Schedule; enabled: boolean; createdAt: number; lastRunAt?: number; lastThreadId?: string; lastError?: string };

export type ClaudeConversation = { sessionId: string; cwd: string; title: string; updatedAt: number; size: number; threadId?: string };

export const isRoleTask = (m: SessionMeta) => !!m.task && m.task.kind !== "handoff";

export type Role = { id: string; name: string; agent: string; model?: string; instructions?: string; when?: string };
export type Team = { review?: string; sendBack?: boolean; auto?: boolean };
export type Checks = { on: boolean; command?: string; rounds?: number; format?: string };

export type BuiltinReport = { installed: boolean; roots: string[]; skills: { name: string; description: string; state: "missing" | "current" | "old" | "edited" | "taken"; same: string[]; parked: string[] }[] };

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "diff"; path: string; oldText: string; newText: string };

export type ThreadItem = { id: string; rev: number; ts: number } & (
  | { kind: "message"; role: "user" | "agent" | "thought"; text: string; streaming: boolean; images?: number }
  | { kind: "tool"; title: string; toolKind: string; status: "pending" | "in_progress" | "completed" | "failed"; detail: string; content: ToolContent[]; diffStat?: { added: number; removed: number } }
  | { kind: "plan"; entries: { content: string; status: "pending" | "in_progress" | "completed"; priority?: string }[] }
  | { kind: "permission"; title: string; toolId?: string; options: { optionId: string; name: string; kind: string }[]; resolved?: string }
  | { kind: "notice"; level: "info" | "error"; text: string }
);

export type ConfigOption = {
  id: string; name: string; category?: string; currentValue: string;
  options: { value: string; name: string; description?: string }[];
};

export type ThreadState = {
  activeTurn: boolean;
  configOptions: ConfigOption[];
  usage?: { used: number; size: number };
  error?: string;
  queued: { id: string; text: string; images?: number }[];
  commands: { name: string; description?: string; hint?: string }[];
  prompt: { image: boolean };
};

export type ThreadResponse = { rev: number; items: ThreadItem[]; state: ThreadState };

export type Settings = {
  defaultAgent?: string;
  claudeAccount?: string;
  textSize: "small" | "normal" | "large";
  theme: "dark" | "light";
  accent?: string;
  notify: { needsYou: boolean; done: boolean; push?: string };
  mcpServers: McpServer[];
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
  termFontSize?: number;
  sendKey?: "enter" | "mod-enter";
  font?: "inter" | "satoshi" | "system" | "mono" | "custom";
  fontName?: string;
  monoFont?: "paper" | "system" | "jetbrains" | "custom";
  monoFontName?: string;
};
export function uiPrefs(s: Settings | null | undefined): Required<UiPrefs> {
  return { statusBar: "slate", bubble: "accent", chatWidth: "normal", termFontSize: 12.5, sendKey: "enter", font: "inter", fontName: "", monoFont: "paper", monoFontName: "", ...(s?.ui ?? {}) };
}
export type McpServer = { id: string; name: string; enabled: boolean; command: string; args: string[]; env: Record<string, string> };

export type GitStatus = {
  isRepo: boolean; branch?: string; base?: string;
  hasUpstream?: boolean; ahead?: number; behind?: number;
  files: { path: string; status: string; added: number; removed: number }[];
  added: number; removed: number;
  pr?: { url: string; number: number; state: string } | null;
};

export type QueueTask = { id: string; text: string; agent: string; cwd: string; worktree?: boolean; status: "waiting" | "running" | "done" | "failed" | "stopped"; threadId?: string; error?: string; addedAt: number; endedAt?: number };
export type QueueState = { running: boolean; tasks: QueueTask[] };
export type Tokens = { input: number; output: number; cacheWrite: number; cacheRead: number; messages: number };
export type UsageReport = {
  at: number; last5h: Tokens; today: Tokens; week: Tokens;
  models: ({ model: string } & Tokens)[]; folders: ({ folder: string } & Tokens)[]; agents?: ({ agent: string } & Tokens)[]; days: ({ day: string } & Tokens)[];
  sources: string[]; partial: boolean;
};
export type PlanLimit = { label: string; used: number; resets?: string };
export type PlanUsage = { agent: string; name: string; detail?: string; plan?: string; limits: PlanLimit[]; error?: string; at: number };
export type FoundMcp = { key: string; name: string; source: string; kind: "stdio" | "remote"; command?: string; args?: string[]; url?: string };
export type FontFamily = { family: string; mono: boolean };
export type SkillInfo = { name: string; description: string; source: string; plugin?: string; path: string };

export type TreeEntry = { name: string; path: string; kind: "dir" | "file"; ignored?: boolean };

export type Checkpoint = { id: string; turn: number; ts: number; label: string; files: number };
export type RestoreResult = { ok: boolean; message: string; restored: number; removed: number };
export type Branch = { name: string; current: boolean; upstream?: string; ahead?: number; behind?: number; lastCommit?: number };
export type Worktree = { path: string; branch?: string; main: boolean };
export type Branches = { isRepo: boolean; current?: string; branches: Branch[]; worktrees: Worktree[] };

export type Commit = { sha: string; short: string; subject: string; author: string; ts: number; refs: string[] };
export type PrDetails = { pr: { number: number; url: string; title: string; state: string; draft: boolean; base: string; head: string; mergeable?: string; feedback?: { author: string; body: string; ts: number; kind: "comment" | "review"; state?: string }[]; checks: { name: string; status: "pass" | "fail" | "pending" | "skipped"; url?: string }[] } | null; reason?: string };

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `Request failed (${res.status})`);
  return data as T;
}
const qs = (o: Record<string, string | number | undefined>) =>
  "?" + Object.entries(o).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");

export const api = {
  agents: () => req<AgentInfo[]>("GET", "/api/agents"),
  limits: (refresh?: boolean) => req<{ accounts: PlanUsage[] }>("GET", "/api/usage/limits" + (refresh ? "?refresh=1" : "")),
  mcpFound: () => req<{ servers: FoundMcp[] }>("GET", "/api/mcp/found"),
  mcpImport: (key: string) => req<Settings>("POST", "/api/mcp/import", { key }),
  exportThread: (id: string) => req<{ markdown: string }>("POST", "/api/thread/export", { id }),
  saveThread: (id: string) => req<{ markdown: string; path: string }>("POST", "/api/thread/export/save", { id }),
  fork: (id: string, model?: string, upTo?: string) => req<SessionMeta>("POST", "/api/fork", { id, model, upTo }),
  buildPlan: (id: string, itemId: string, model?: string) => req<SessionMeta>("POST", "/api/build-plan", { id, itemId, model }),
  automations: () => req<{ automations: Automation[] }>("GET", "/api/automations"),
  saveAutomation: (a: Partial<Automation>) => req<Automation>("POST", "/api/automations", a),
  removeAutomation: (id: string) => req<{ ok: true }>("POST", "/api/automations/remove", { id }),
  runAutomation: (id: string) => req<SessionMeta>("POST", "/api/automations/run", { id }),
  share: () => req<ShareView>("GET", "/api/share"),
  setShare: (b: { on?: boolean; renew?: boolean }) => req<ShareView>("POST", "/api/share", b),
  claudeHistory: () => req<{ conversations: ClaudeConversation[] }>("GET", "/api/history/claude"),
  importClaude: (sessionId: string) => req<SessionMeta>("POST", "/api/history/claude/import", { sessionId }),
  restartDaemon: () => req<{ ok: true }>("POST", "/api/daemon/restart"),
  usage: () => req<UsageReport>("GET", "/api/usage"),
  queue: () => req<QueueState>("GET", "/api/queue"),
  queueAdd: (t: { text: string; agent: string; cwd?: string; worktree?: boolean }) => req<QueueState>("POST", "/api/queue/add", t),
  queueRemove: (id: string) => req<QueueState>("POST", "/api/queue/remove", { id }),
  queueMove: (id: string, by: 1 | -1) => req<QueueState>("POST", "/api/queue/move", { id, by }),
  queueClear: () => req<QueueState>("POST", "/api/queue/clear", {}),
  queueRun: (on: boolean) => req<QueueState>("POST", "/api/queue/run", { on }),
  testPush: () => req<{ ok: true }>("POST", "/api/notify/test"),
  fonts: () => req<{ fonts: FontFamily[] }>("GET", "/api/fonts"),
  installSkills: (source: string, target: "claude" | "shared") => req<{ installed: { name: string; path: string }[]; skipped: { name: string; reason: string }[] }>("POST", "/api/skills/install", { source, target }),
  skills: () => req<{ skills: SkillInfo[] }>("GET", "/api/skills"),
  previewPorts: (id: string) => req<{ ports: { port: number; command: string; cwd?: string; here?: boolean }[] }>("GET", `/api/preview/ports?id=${encodeURIComponent(id)}`),
  preview: (to: { port: number } | { url: string } | { path: string }) => req<{ url: string; path: string }>("POST", "/api/preview", to),
  builtinSkills: () => req<BuiltinReport>("GET", "/api/skills/builtin"),
  setBuiltinSkills: (on: boolean, name?: string) => req<BuiltinReport & { left: string[]; parked: number; restored: number; kept: number }>("POST", "/api/skills/builtin", { on, name }),
  list: () => req<SessionMeta[]>("GET", "/api/list"),
  compare: (b: { agents: string[]; cwd?: string; prompt: string; plan?: boolean }) => req<{ group: string; sessions: SessionMeta[] }>("POST", "/api/compare", b),
  spawn: (b: { agent: string; cwd?: string; name?: string; prompt?: string; worktree?: boolean; plan?: boolean }) => req<SessionMeta>("POST", "/api/spawn", b),
  thread: (id: string, since = 0) => req<ThreadResponse>("GET", "/api/thread" + qs({ id, since })),
  prompt: (id: string, text: string, files?: string[], role?: string, images?: PromptImage[], plan?: boolean) => req<{ ok: true; queued: boolean; routed?: { role: string; sessionId: string } }>("POST", "/api/prompt", { id, text, files, role, images, plan: plan || undefined }),
  handoff: (id: string, agent: string, model?: string, cwd?: string) => req<SessionMeta>("POST", "/api/handoff", { id, agent, model, cwd }),
  cancel: (id: string) => req<{ ok: true }>("POST", "/api/cancel", { id }),
  permission: (id: string, requestId: string, optionId: string | null) => req<{ ok: true }>("POST", "/api/permission", { id, requestId, optionId }),
  config: (id: string, configId: string, value: string) => req<{ ok: true }>("POST", "/api/config", { id, configId, value }),
  kill: (id: string) => req<{ ok: true }>("POST", "/api/kill", { id }),
  resume: (id: string) => req<{ ok: true }>("POST", "/api/resume", { id }),
  remove: (id: string) => req<{ ok: true }>("POST", "/api/remove", { id }),
  rename: (id: string, name: string) => req<{ ok: true }>("POST", "/api/rename", { id, name }),
  unqueue: (id: string, queueId: string) => req<{ ok: true }>("POST", "/api/unqueue", { id, queueId }),
  watchPr: (id: string, on: boolean) => req<{ ok: true }>("POST", "/api/thread/watch", { id, on }),
  threadPanel: (id: string, on: boolean) => req<{ ok: true }>("POST", "/api/thread/panel", { id, on }),
  panelNext: () => req<{ call: { callId: string; sessionId: string; op: string; args: Record<string, unknown> } | null }>("GET", "/api/panel/next"),
  panelResult: (callId: string, ok: boolean, data: unknown) => req<{ ok: true }>("POST", "/api/panel/result", { callId, ok, data }),
  threadMcp: (id: string, off: string[]) => req<{ ok: true }>("POST", "/api/thread/mcp", { id, off }),
  flag: (id: string, b: { pinned?: boolean; archived?: boolean; snoozed?: number | null }) => req<{ ok: true }>("POST", "/api/flag", { id, ...b }),
  files: (id: string, q: string) => req<{ files: string[] }>("GET", "/api/files" + qs({ id, q })),
  search: (q: string) => req<{ matches: { id: string; itemId: string; role: string; snippet: string }[] }>("GET", "/api/search" + qs({ q })),
  settings: () => req<Settings>("GET", "/api/settings"),
  saveSettings: (p: Partial<Settings>) => req<Settings>("POST", "/api/settings", p),
  browse: (path?: string, hidden?: boolean) => req<{ path: string; parent: string | null; home: string; repo: boolean; entries: { name: string; path: string; repo: boolean }[]; truncated: boolean }>("GET", "/api/browse" + qs({ path, hidden: hidden ? 1 : undefined })),
  gitStatus: (id: string) => req<GitStatus>("GET", "/api/git/status" + qs({ id })),
  gitDiff: (id: string, path: string) => req<{ diff: string; truncated: boolean }>("GET", "/api/git/diff" + qs({ id, path })),
  gitAction: (id: string, action: string, message?: string) => req<{ ok: boolean; steps: { step: string; ok: boolean; message: string }[]; prUrl?: string }>("POST", "/api/git/action", { id, action, message }),
  tree: (id: string, path?: string) => req<{ entries: TreeEntry[]; truncated: boolean }>("GET", "/api/fs/tree" + qs({ id, path })),
  scripts: (id: string) => req<{ runner: string | null; scripts: { name: string; command: string }[]; check: string | null }>("GET", "/api/scripts" + qs({ id })),
  openApps: () => req<{ apps: { id: string; name: string }[] }>("GET", "/api/open/apps"),
  open: (id: string, app: string, path?: string) => req<{ ok: true }>("POST", "/api/open", { id, app, path }),
  gitLog: (id: string, q?: string) => req<{ commits: Commit[] }>("GET", "/api/git/log" + qs({ id, q })),
  gitPr: (id: string) => req<PrDetails>("GET", "/api/git/pr" + qs({ id })),
  prMerge: (id: string, method: "merge" | "squash" | "rebase") => req<{ ok: boolean; message: string }>("POST", "/api/git/pr/merge", { id, method }),
  checkpoints: (id: string) => req<{ checkpoints: Checkpoint[] }>("GET", "/api/checkpoints" + qs({ id })),
  restoreCheckpoint: (id: string, checkpointId: string) => req<RestoreResult>("POST", "/api/checkpoints/restore", { id, checkpointId }),
  branches: (id: string) => req<Branches>("GET", "/api/git/branches" + qs({ id })),
  switchBranch: (id: string, branch: string, create?: boolean) => req<{ ok: boolean; message: string }>("POST", "/api/git/switch", { id, branch, create }),
  terminal: (id: string) => req<SessionMeta>("POST", "/api/terminal", { id }),
  terminalNew: (id: string) => req<SessionMeta>("POST", "/api/terminal/new", { id }),
  ptySend: (id: string, data: string) => req<{ ok: true }>("POST", "/api/send", { id, data, enter: false }),
  ptyResize: (id: string, cols: number, rows: number) => req<{ ok: true }>("POST", "/api/resize", { id, cols, rows }),
};

export { ApiError };
