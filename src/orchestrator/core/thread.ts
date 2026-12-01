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
  ConfigOption,
  ThreadItem,
  ThreadItemBody,
  ThreadResponse,
  ThreadState,
  ToolContent,
} from "../protocol.ts";

/** Caps from CONTRACT.md. */
export const TEXT_CAP = 20_000;
export const DIFF_CAP = 100_000;
/** Above this many line pairs the diff stat falls back to "all lines changed". */
const LCS_CELL_LIMIT = 4_000_000;

type Item<K extends ThreadItem["kind"]> = Extract<ThreadItem, { kind: K }>;
type Role = Item<"message">["role"];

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

/** Added/removed line counts between two texts (LCS on the lines that differ). */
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

/** One-line summary of a tool call: first location path, or the command, else "". */
function toolDetail(u: ToolCallUpdate): string | undefined {
  const loc = u.locations?.[0]?.path;
  if (loc) return loc;
  const raw = u.rawInput;
  if (raw && typeof raw === "object") {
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
    // "terminal" and "session" content are not supported in this round.
  }
  return { content, diffStat: stat };
}

/**
 * The conversation of one ACP session as a list of items (see CONTRACT.md).
 *
 * Pure state: it takes ACP update objects and turn events, and has no process,
 * connection or I/O. Items are only appended; an existing item changes in
 * place and gets the new session `rev`.
 */
export class Thread {
  rev = 0;
  readonly items: ThreadItem[] = [];
  activeTurn = false;
  error?: string;
  /** Agent-provided session title. */
  title?: string;
  usage?: { used: number; size: number };

  private readonly byId = new Map<string, ThreadItem>();
  /** ACP toolCallId → item id (they differ only when the id was already taken). */
  private readonly toolIds = new Map<string, string>();
  private seq = 0;
  /** The message that further chunks extend. */
  private current?: Item<"message">;
  /** The plan item of the running turn; plan updates replace its entries. */
  private plan?: Item<"plan">;
  private agentOptions: ConfigOption[] = [];
  private modes?: SessionModeState;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  // ---- reading -------------------------------------------------------------

  /** Items changed after `since` (all when 0/absent) plus the current state. */
  snapshot(since = 0): ThreadResponse {
    const items = since > 0 ? this.items.filter((i) => i.rev > since) : [...this.items];
    return { rev: this.rev, items, state: this.state() };
  }

  state(): ThreadState {
    const state: ThreadState = { activeTurn: this.activeTurn, configOptions: this.configOptions() };
    if (this.usage) state.usage = this.usage;
    if (this.error) state.error = this.error;
    return state;
  }

  /** Select options, with a legacy mode list exposed as `id: "mode"`. */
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

  /** True when the `mode` option stands for the legacy `session/set_mode` list. */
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

  // ---- internals -----------------------------------------------------------

  private touch(item: ThreadItem): void {
    item.rev = ++this.rev;
  }

  private freeId(wanted: string): string {
    let id = wanted;
    while (this.byId.has(id)) id = `${wanted}#${++this.seq}`;
    return id;
  }

  /** Append a new item; any message being streamed ends here. */
  private append<B extends ThreadItemBody>(body: B, id?: string): B & { id: string; rev: number; ts: number } {
    this.closeMessage();
    const item = { id: this.freeId(id ?? `i${++this.seq}`), rev: ++this.rev, ts: this.now(), ...body };
    this.items.push(item as ThreadItem);
    this.byId.set(item.id, item as ThreadItem);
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

  // ---- ACP session updates -------------------------------------------------

  /** Apply one `session/update`. Unknown variants are ignored. */
  apply(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        // The prompt is added when it is sent; an echo during the turn would duplicate it.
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
        return;
      case "usage_update":
        this.usage = { used: update.used, size: update.size };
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

  /** Create or update the tool item for `u.toolCallId` and return it. */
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

  // ---- config --------------------------------------------------------------

  /** Replace the agent's config options (boolean options are dropped, groups flattened). */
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
  }

  setModes(modes: SessionModeState | null | undefined): void {
    this.modes = modes ?? undefined;
  }

  setCurrentMode(modeId: string): void {
    if (this.modes) this.modes = { ...this.modes, currentModeId: modeId };
    const option = this.agentOptions.find((o) => o.category === "mode");
    if (option) option.currentValue = modeId;
  }

  // ---- turns ---------------------------------------------------------------

  /** A prompt was sent: add it as the user's message and mark the turn as running. */
  startTurn(text: string): void {
    this.append({ kind: "message", role: "user", text, streaming: false });
    this.plan = undefined;
    this.activeTurn = true;
  }

  /** The prompt request returned. */
  endTurn(stopReason: StopReason | string): void {
    this.closeMessage();
    this.cancelPermissions();
    if (stopReason === "cancelled") this.failRunningTools();
    this.activeTurn = false;
    const n = STOP_NOTICES[stopReason];
    if (n) this.notice(n.level, n.text);
    else if (stopReason !== "end_turn") this.notice("info", `The turn ended (${stopReason}).`);
  }

  /** The prompt request failed; the session itself may still be usable. */
  failTurn(message: string): void {
    this.closeMessage();
    this.cancelPermissions();
    this.failRunningTools();
    this.activeTurn = false;
    this.notice("error", message);
  }

  /** The session is over. With `error` it cannot continue and says why. */
  close(error?: string): void {
    this.closeMessage();
    this.cancelPermissions();
    this.failRunningTools();
    this.activeTurn = false;
    if (error && !this.error) {
      this.error = error;
      this.notice("error", error);
    }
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

  // ---- permissions ---------------------------------------------------------

  /** The agent asks before running a tool. Returns the id of the permission item. */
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

  /** Record the answer (`null` = cancelled). False when it is unknown or already answered. */
  resolvePermission(id: string, optionId: string | null): boolean {
    const item = this.byId.get(id);
    if (!item || item.kind !== "permission" || item.resolved !== undefined) return false;
    if (optionId !== null && !item.options.some((o) => o.optionId === optionId)) return false;
    item.resolved = optionId ?? "cancelled";
    this.touch(item);
    return true;
  }

  /** Every unanswered permission becomes `resolved: "cancelled"`. */
  cancelPermissions(): void {
    for (const p of this.pendingPermissions()) {
      p.resolved = "cancelled";
      this.touch(p);
    }
  }
}
