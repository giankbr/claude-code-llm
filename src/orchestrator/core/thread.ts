import type {
  ContentBlock,
  ContentChunk,
  PermissionOption as AcpPermissionOption,
  Plan,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  StopReason,
  ToolCallContent,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type {
  AgentCommand,
  ConfigOption,
  PromptImage,
  QueuedMessage,
  ThreadItem,
  ThreadItemBody,
  ThreadResponse,
  ThreadState,
  ToolContent,
} from "../protocol.ts";

export const TEXT_CAP = 20_000;
export const DIFF_CAP = 100_000;
export const QUEUE_MAX = 20;
export const COMMANDS_MAX = 300;
export const RESTORE_REV_JUMP = 10_000;
const LCS_CELL_LIMIT = 4_000_000;

type Item<K extends ThreadItem["kind"]> = Extract<ThreadItem, { kind: K }>;
type Role = Item<"message">["role"];

export type QueueEntry = { id: string; text: string; files?: string[]; images?: PromptImage[] };

export type ThreadData = {
  rev: number;
  seq: number;
  items: ThreadItem[];
  title?: string;
  usage?: { used: number; size: number };
  error?: string;
  configOptions: ConfigOption[];
  modes?: SessionModeState;
  queue: QueueEntry[];
  commands: AgentCommand[];
  promptImage?: boolean;
  toolIds: [string, string][];
};

const STOP_NOTICES: Record<string, { level: "info" | "error"; text: string }> = {
  cancelled: { level: "info", text: "Stopped." },
  refusal: { level: "error", text: "The agent refused to continue." },
  max_tokens: { level: "error", text: "The agent reached its token limit before finishing." },
  max_turn_requests: { level: "error", text: "The agent reached the request limit for one turn before finishing." },
};

function capText(text: string): string {
  return text.length > TEXT_CAP ? text.slice(0, TEXT_CAP - 1) + "…" : text;
}

function blockText(block: ContentBlock): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    case "resource_link":
      return `[${block.name || block.uri}](${block.uri})`;
    case "resource":
      return "text" in block.resource ? block.resource.text : `[${block.resource.uri}]`;
    default:
      return "";
  }
}

function lines(text: string): string[] {
  if (text === "") return [];
  const out = text.split("\n");
  if (out[out.length - 1] === "") out.pop();
  return out;
}

export function diffStat(oldText: string, newText: string): { added: number; removed: number } {
  const a = lines(oldText);
  const b = lines(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 || m === 0 || n * m > LCS_CELL_LIMIT) return { added: m, removed: n };
  let prev = new Uint32Array(m + 1);
  let cur = new Uint32Array(m + 1);
  for (let i = 1; i <= n; i++) {
    const line = a[start + i - 1];
    for (let j = 1; j <= m; j++) {
      cur[j] = line === b[start + j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    }
    [prev, cur] = [cur, prev];
  }
  const common = prev[m]!;
  return { added: m - common, removed: n - common };
}

function toolDetail(u: ToolCallUpdate): string | undefined {
  const loc = u.locations?.[0]?.path;
  if (loc) return loc;
  const raw = u.rawInput;
  if (raw && typeof raw === "object") {
    const url = (raw as { url?: unknown }).url;
    if (typeof url === "string" && /^https?:\/\//i.test(url)) return url.slice(0, 300);
    const cmd = (raw as { command?: unknown }).command;
    const text = typeof cmd === "string" ? cmd : Array.isArray(cmd) ? cmd.join(" ") : "";
    if (text) {
      const first = text.split("\n")[0]!.trim();
      return first.length > 300 ? first.slice(0, 299) + "…" : first;
    }
  }
  return undefined;
}

function convertContent(list: ToolCallContent[]): {
  content: ToolContent[];
  diffStat?: { added: number; removed: number };
} {
  const content: ToolContent[] = [];
  let stat: { added: number; removed: number } | undefined;
  for (const c of list) {
    if (c.type === "content") {
      const text = blockText(c.content);
      if (text) content.push({ type: "text", text: capText(text) });
    } else if (c.type === "diff") {
      const oldText = c.oldText ?? "";
      const s = diffStat(oldText, c.newText);
      stat = { added: (stat?.added ?? 0) + s.added, removed: (stat?.removed ?? 0) + s.removed };
      content.push({
        type: "diff",
        path: c.path,
        oldText: oldText.slice(0, DIFF_CAP),
        newText: c.newText.slice(0, DIFF_CAP),
      });
    }
  }
  return { content, diffStat: stat };
}

const STATE_UPDATES = new Set<string>([
  "current_mode_update",
  "config_option_update",
  "session_info_update",
  "usage_update",
  "available_commands_update",
]);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const num = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(v as T) ? (v as T) : fallback;

function readItem(raw: unknown): { item: ThreadItem; settled: boolean } | null {
  if (!isObj(raw) || typeof raw.id !== "string" || !raw.id) return null;
  const base = { id: raw.id, rev: Math.max(0, Math.floor(num(raw.rev))), ts: num(raw.ts) };
  switch (raw.kind) {
    case "message": {
      if (typeof raw.text !== "string") return null;
      const role = oneOf(raw.role, ["user", "agent", "thought"] as const, "agent");
      const item: Item<"message"> = { ...base, kind: "message", role, text: raw.text, streaming: false };
      if (typeof raw.images === "number" && Number.isInteger(raw.images) && raw.images > 0) item.images = raw.images;
      return { item, settled: raw.streaming === true };
    }
    case "tool": {
      const status = oneOf(raw.status, ["pending", "in_progress", "completed", "failed"] as const, "failed");
      const open = status === "pending" || status === "in_progress";
      const content = (Array.isArray(raw.content) ? raw.content : []).flatMap((c): ToolContent[] => {
        if (!isObj(c)) return [];
        if (c.type === "text" && typeof c.text === "string") return [{ type: "text", text: c.text }];
        if (c.type === "diff" && typeof c.path === "string") {
          return [{ type: "diff", path: c.path, oldText: str(c.oldText), newText: str(c.newText) }];
        }
        return [];
      });
      const item: Item<"tool"> = {
        ...base,
        kind: "tool",
        title: str(raw.title, "Tool"),
        toolKind: str(raw.toolKind, "other"),
        status: open ? "failed" : status,
        detail: str(raw.detail),
        content,
      };
      if (isObj(raw.diffStat)) item.diffStat = { added: num(raw.diffStat.added), removed: num(raw.diffStat.removed) };
      return { item, settled: open };
    }
    case "plan": {
      const entries = (Array.isArray(raw.entries) ? raw.entries : []).flatMap((e) => {
        if (!isObj(e) || typeof e.content !== "string") return [];
        const status = oneOf(e.status, ["pending", "in_progress", "completed"] as const, "pending");
        return [{ content: e.content, status, ...(typeof e.priority === "string" ? { priority: e.priority } : {}) }];
      });
      return { item: { ...base, kind: "plan", entries }, settled: false };
    }
    case "permission": {
      const options = (Array.isArray(raw.options) ? raw.options : []).flatMap((o) =>
        isObj(o) && typeof o.optionId === "string" ? [{ optionId: o.optionId, name: str(o.name, o.optionId), kind: str(o.kind) }] : []
      );
      const open = typeof raw.resolved !== "string";
      const item: Item<"permission"> = {
        ...base,
        kind: "permission",
        title: str(raw.title),
        options,
        resolved: open ? "cancelled" : (raw.resolved as string),
      };
      if (typeof raw.toolId === "string") item.toolId = raw.toolId;
      return { item, settled: open };
    }
    case "notice":
      if (typeof raw.text !== "string") return null;
      return { item: { ...base, kind: "notice", level: raw.level === "error" ? "error" : "info", text: raw.text }, settled: false };
    default:
      return null;
  }
}

function readConfigOptions(raw: unknown): ConfigOption[] {
  return (Array.isArray(raw) ? raw : []).flatMap((o): ConfigOption[] => {
    if (!isObj(o) || typeof o.id !== "string" || typeof o.currentValue !== "string") return [];
    const options = (Array.isArray(o.options) ? o.options : []).flatMap((x) =>
      isObj(x) && typeof x.value === "string"
        ? [{ value: x.value, name: str(x.name, x.value), ...(typeof x.description === "string" ? { description: x.description } : {}) }]
        : []
    );
    return [
      {
        id: o.id,
        name: str(o.name, o.id),
        ...(typeof o.category === "string" ? { category: o.category } : {}),
        currentValue: o.currentValue,
        options,
      },
    ];
  });
}

function readModes(raw: unknown): SessionModeState | undefined {
  if (!isObj(raw) || typeof raw.currentModeId !== "string" || !Array.isArray(raw.availableModes)) return undefined;
  const availableModes = raw.availableModes.flatMap((m) =>
    isObj(m) && typeof m.id === "string"
      ? [{ id: m.id, name: str(m.name, m.id), ...(typeof m.description === "string" ? { description: m.description } : {}) }]
      : []
  );
  return { currentModeId: raw.currentModeId, availableModes };
}

export class Thread {
  rev = 0;
  readonly items: ThreadItem[] = [];
  activeTurn = false;
  error?: string;
  title?: string;
  usage?: { used: number; size: number };
  readonly queue: QueueEntry[] = [];
  commands: AgentCommand[] = [];
  promptImage = false;
  onChange?: () => void;

  private readonly byId = new Map<string, ThreadItem>();
  private readonly toolIds = new Map<string, string>();
  private seq = 0;
  private current?: Item<"message">;
  private plan?: Item<"plan">;
  private agentOptions: ConfigOption[] = [];
  private modes?: SessionModeState;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  nameIfUntitled(title: string): void {
    if (this.title) return;
    this.title = title;
    this.changed();
  }

  firstAsk(): string | undefined {
    for (const i of this.items) {
      if (i.kind !== "message" || i.role !== "user") continue;
      const line = i.text.replace(/\s+/g, " ").trim();
      if (!line) continue;
      return line.length > 60 ? line.slice(0, 59).trimEnd() + "…" : line;
    }
    return undefined;
  }

  snapshot(since = 0): ThreadResponse {
    const items = since > 0 ? this.items.filter((i) => i.rev > since) : [...this.items];
    return { rev: this.rev, items, state: this.state() };
  }

  state(): ThreadState {
    const state: ThreadState = {
      activeTurn: this.activeTurn,
      configOptions: this.configOptions(),
      queued: this.queue.map((q) => ({ id: q.id, text: q.text, ...(q.images?.length ? { images: q.images.length } : {}) })),
      commands: this.commands,
      prompt: { image: this.promptImage },
    };
    if (this.usage) state.usage = this.usage;
    if (this.error) state.error = this.error;
    return state;
  }

  configOptions(): ConfigOption[] {
    if (!this.usesLegacyMode()) return this.agentOptions;
    const m = this.modes!;
    return [
      ...this.agentOptions,
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        currentValue: m.currentModeId,
        options: m.availableModes.map((x) => ({
          value: x.id,
          name: x.name,
          ...(x.description ? { description: x.description } : {}),
        })),
      },
    ];
  }

  usesLegacyMode(): boolean {
    return (
      !!this.modes &&
      this.modes.availableModes.length > 0 &&
      !this.agentOptions.some((o) => o.category === "mode" || o.id === "mode")
    );
  }

  hasPendingPermission(): boolean {
    return this.pendingPermissions().length > 0;
  }

  pendingPermissions(): Item<"permission">[] {
    return this.items.filter((i): i is Item<"permission"> => i.kind === "permission" && i.resolved === undefined);
  }

  get(id: string): ThreadItem | undefined {
    return this.byId.get(id);
  }

  serialise(): ThreadData {
    const data: ThreadData = {
      rev: this.rev,
      seq: this.seq,
      items: this.items,
      configOptions: this.agentOptions,
      queue: this.queue.map((q) => ({ id: q.id, text: q.text, ...(q.files ? { files: q.files } : {}) })),
      commands: this.commands,
      toolIds: [...this.toolIds].filter(([callId, itemId]) => callId !== itemId),
    };
    if (this.title) data.title = this.title;
    if (this.usage) data.usage = this.usage;
    if (this.error) data.error = this.error;
    if (this.modes) data.modes = this.modes;
    if (this.promptImage) data.promptImage = true;
    return data;
  }

  static restore(data: unknown, now: () => number = Date.now): Thread {
    if (!isObj(data) || !Array.isArray(data.items)) throw new Error("not a stored thread");
    const t = new Thread(now);
    const settled: ThreadItem[] = [];
    let rev = Math.max(0, Math.floor(num(data.rev)));
    for (const raw of data.items) {
      const read = readItem(raw);
      if (!read || t.byId.has(read.item.id)) continue;
      t.items.push(read.item);
      t.byId.set(read.item.id, read.item);
      rev = Math.max(rev, read.item.rev);
      if (read.settled) settled.push(read.item);
      if (read.item.kind === "tool") t.toolIds.set(read.item.id, read.item.id);
    }
    for (const pair of Array.isArray(data.toolIds) ? data.toolIds : []) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string" && t.byId.get(pair[1])?.kind === "tool") {
        t.toolIds.delete(pair[1]);
        t.toolIds.set(pair[0], pair[1]);
      }
    }
    t.seq = Math.max(Math.floor(num(data.seq)), t.items.length);
    t.rev = rev + RESTORE_REV_JUMP;
    for (const item of settled) item.rev = ++t.rev;

    if (typeof data.title === "string" && data.title) t.title = data.title;
    if (typeof data.error === "string" && data.error) t.error = data.error;
    if (isObj(data.usage)) t.usage = { used: num(data.usage.used), size: num(data.usage.size) };
    t.agentOptions = readConfigOptions(data.configOptions);
    t.modes = readModes(data.modes);
    t.promptImage = data.promptImage === true;
    for (const q of Array.isArray(data.queue) ? data.queue : []) {
      if (t.queue.length >= QUEUE_MAX) break;
      if (!isObj(q) || typeof q.id !== "string" || typeof q.text !== "string" || !q.text.trim()) continue;
      const entry: QueueEntry = { id: q.id, text: q.text };
      if (Array.isArray(q.files)) {
        const files = q.files.filter((f): f is string => typeof f === "string" && !!f);
        if (files.length > 0) entry.files = files;
      }
      t.queue.push(entry);
    }
    const commands = (Array.isArray(data.commands) ? data.commands : []).filter(isObj);
    t.setCommands(commands.map((c) => ({ name: c.name, description: c.description, input: { hint: c.hint } })));
    return t;
  }

  private bump(): number {
    this.rev += 1;
    this.onChange?.();
    return this.rev;
  }

  private changed(): void {
    this.onChange?.();
  }

  private touch(item: ThreadItem): void {
    item.rev = this.bump();
  }

  private freeId(wanted: string): string {
    let id = wanted;
    while (this.byId.has(id)) id = `${wanted}#${++this.seq}`;
    return id;
  }

  private append<B extends ThreadItemBody>(body: B, id?: string): B & { id: string; rev: number; ts: number } {
    this.closeMessage();
    const item = { id: this.freeId(id ?? `i${++this.seq}`), rev: this.rev + 1, ts: this.now(), ...body };
    this.items.push(item as ThreadItem);
    this.byId.set(item.id, item as ThreadItem);
    this.bump();
    return item;
  }

  private closeMessage(): void {
    const m = this.current;
    this.current = undefined;
    if (m && m.streaming) {
      m.streaming = false;
      this.touch(m);
    }
  }

  apply(update: SessionUpdate, replay = false): void {
    if (replay && !STATE_UPDATES.has(update.sessionUpdate)) return;
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        if (!this.activeTurn) this.chunk("user", update);
        return;
      case "agent_message_chunk":
        return this.chunk("agent", update);
      case "agent_thought_chunk":
        return this.chunk("thought", update);
      case "tool_call":
      case "tool_call_update":
        this.upsertTool(update);
        return;
      case "plan":
        return this.setPlan(update);
      case "current_mode_update":
        this.setCurrentMode(update.currentModeId);
        return;
      case "config_option_update":
        return this.setConfigOptions(update.configOptions);
      case "session_info_update":
        if (update.title !== undefined) this.title = update.title || undefined;
        this.changed();
        return;
      case "usage_update":
        this.usage = { used: update.used, size: update.size };
        this.changed();
        return;
      case "available_commands_update":
        this.setCommands(update.availableCommands);
        return;
      case "notice": {
        const text = update.description ? `${update.title}: ${update.description}` : update.title;
        this.notice(update.severity === "error" ? "error" : "info", text);
        return;
      }
      default:
        return;
    }
  }

  private chunk(role: Role, update: ContentChunk): void {
    const text = blockText(update.content);
    if (!text) return;
    let target: Item<"message"> | undefined;
    let id: string | undefined;
    if (update.messageId) {
      const existing = this.byId.get(update.messageId) ?? this.byId.get(`${update.messageId}:${role}`);
      if (existing?.kind === "message" && existing.role === role) target = existing;
      else id = existing ? `${update.messageId}:${role}` : update.messageId;
    } else if (this.current && this.current.role === role) {
      target = this.current;
    }
    if (target) {
      if (target !== this.current) this.closeMessage();
      target.text += text;
      target.streaming = true;
      this.touch(target);
      this.current = target;
    } else {
      this.current = this.append({ kind: "message", role, text, streaming: true }, id);
    }
  }

  upsertTool(u: ToolCallUpdate): Item<"tool"> {
    const known = this.byId.get(this.toolIds.get(u.toolCallId) ?? "");
    let item: Item<"tool">;
    if (known?.kind === "tool") {
      item = known;
      this.touch(item);
    } else {
      item = this.append(
        { kind: "tool", title: "Tool", toolKind: "other", status: "pending", detail: "", content: [] },
        u.toolCallId
      );
      this.toolIds.set(u.toolCallId, item.id);
    }
    if (u.title) item.title = u.title;
    if (u.kind) item.toolKind = u.kind;
    if (u.status) item.status = u.status;
    const detail = toolDetail(u);
    if (detail !== undefined) item.detail = detail;
    if (u.content) {
      const { content, diffStat: stat } = convertContent(u.content);
      item.content = content;
      if (stat) item.diffStat = stat;
      else delete item.diffStat;
    }
    return item;
  }

  private setPlan(plan: Plan): void {
    const entries = plan.entries.map((e) => ({ content: e.content, status: e.status, priority: e.priority }));
    if (this.plan) {
      this.plan.entries = entries;
      this.touch(this.plan);
    } else {
      this.plan = this.append({ kind: "plan", entries });
    }
  }

  setConfigOptions(options: SessionConfigOption[] | null | undefined): void {
    this.agentOptions = (options ?? []).flatMap((o): ConfigOption[] => {
      if (o.type !== "select") return [];
      const flat = (o.options as Array<{ value?: string; name: string; description?: string | null; options?: unknown }>).flatMap(
        (x) => (Array.isArray(x.options) ? (x.options as { value: string; name: string; description?: string | null }[]) : [x])
      );
      return [
        {
          id: o.id,
          name: o.name,
          ...(o.category ? { category: o.category } : {}),
          currentValue: o.currentValue,
          options: flat.map((x) => ({
            value: String(x.value),
            name: x.name,
            ...(x.description ? { description: x.description } : {}),
          })),
        },
      ];
    });
    this.changed();
  }

  setPromptImage(accepted: boolean): void {
    if (this.promptImage === accepted) return;
    this.promptImage = accepted;
    this.bump();
  }

  userTurns(): number {
    let n = 0;
    for (const item of this.items) if (item.kind === "message" && item.role === "user") n++;
    return n;
  }

  setModes(modes: SessionModeState | null | undefined): void {
    this.modes = modes ?? undefined;
    this.changed();
  }

  setCurrentMode(modeId: string): void {
    if (this.modes) this.modes = { ...this.modes, currentModeId: modeId };
    const option = this.agentOptions.find((o) => o.category === "mode");
    if (option) option.currentValue = modeId;
    this.changed();
  }

  setCommands(list: readonly { name?: unknown; description?: unknown; input?: unknown }[] | null | undefined): void {
    const out: AgentCommand[] = [];
    const seen = new Set<string>();
    for (const c of Array.isArray(list) ? list : []) {
      if (out.length >= COMMANDS_MAX) break;
      if (!c || typeof c.name !== "string") continue;
      const name = c.name.trim().replace(/^\/+/, "");
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const command: AgentCommand = { name };
      if (typeof c.description === "string" && c.description.trim()) command.description = c.description.trim();
      const hint = c.input && typeof c.input === "object" ? (c.input as { hint?: unknown }).hint : undefined;
      if (typeof hint === "string" && hint.trim()) command.hint = hint.trim();
      out.push(command);
    }
    this.commands = out;
    this.bump();
  }

  enqueue(text: string, files?: string[], images?: PromptImage[]): string {
    if (this.queue.length >= QUEUE_MAX) throw new Error("The queue is full");
    const entry: QueueEntry = { id: `q${++this.seq}`, text };
    if (files && files.length > 0) entry.files = [...files];
    if (images && images.length > 0) entry.images = [...images];
    this.queue.push(entry);
    this.bump();
    return entry.id;
  }

  unqueue(id: string): boolean {
    const at = this.queue.findIndex((q) => q.id === id);
    if (at === -1) return false;
    this.queue.splice(at, 1);
    this.bump();
    return true;
  }

  dequeue(): QueueEntry | undefined {
    const entry = this.queue.shift();
    if (entry) this.bump();
    return entry;
  }

  clearQueue(): void {
    if (this.queue.length === 0) return;
    this.queue.length = 0;
    this.bump();
  }

  startTurn(text: string, images = 0): void {
    this.append({ kind: "message", role: "user", text, streaming: false, ...(images > 0 ? { images } : {}) });
    this.plan = undefined;
    this.activeTurn = true;
    this.changed();
  }

  endTurn(stopReason: StopReason | string): void {
    this.closeMessage();
    this.cancelPermissions();
    if (stopReason === "cancelled") this.failRunningTools();
    this.activeTurn = false;
    this.changed();
    const n = STOP_NOTICES[stopReason];
    if (n) this.notice(n.level, n.text);
    else if (stopReason !== "end_turn") this.notice("info", `The turn ended (${stopReason}).`);
  }

  failTurn(message: string): void {
    this.closeMessage();
    this.cancelPermissions();
    this.failRunningTools();
    this.activeTurn = false;
    this.notice("error", message);
  }

  reopen(): void {
    if (this.error === undefined) return;
    this.error = undefined;
    this.bump();
  }

  close(error?: string): void {
    this.closeMessage();
    this.cancelPermissions();
    this.failRunningTools();
    this.activeTurn = false;
    if (error && !this.error) {
      this.error = error;
      this.notice("error", error);
    }
    this.changed();
  }

  notice(level: "info" | "error", text: string): void {
    this.append({ kind: "notice", level, text });
  }

  private failRunningTools(): void {
    for (const item of this.items) {
      if (item.kind === "tool" && (item.status === "pending" || item.status === "in_progress")) {
        item.status = "failed";
        this.touch(item);
      }
    }
  }

  addPermission(request: { toolCall: ToolCallUpdate; options: AcpPermissionOption[] }): string {
    const tool = this.upsertTool(request.toolCall);
    const item = this.append(
      {
        kind: "permission",
        title: request.toolCall.title || tool.title,
        toolId: tool.id,
        options: request.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
      },
      `perm-${++this.seq}`
    );
    return item.id;
  }

  resolvePermission(id: string, optionId: string | null): boolean {
    const item = this.byId.get(id);
    if (!item || item.kind !== "permission" || item.resolved !== undefined) return false;
    if (optionId !== null && !item.options.some((o) => o.optionId === optionId)) return false;
    item.resolved = optionId ?? "cancelled";
    this.touch(item);
    return true;
  }

  cancelPermissions(): void {
    for (const p of this.pendingPermissions()) {
      p.resolved = "cancelled";
      this.touch(p);
    }
  }
}
