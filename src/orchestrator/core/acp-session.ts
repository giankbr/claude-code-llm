import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentState, GitInfo, McpServer, PromptImage, PromptResult, SessionMeta, SessionStatus, TaskLink, ThreadResponse } from "../protocol.ts";
import { resolveMcpServers } from "../settings.ts";
import { panelServer, BROWSER_ID, isPlaywright, wantsBrowser, withBrowser, type BrowserMode } from "../agentbrowser.ts";
import { STORE_VERSION, type StoredSession } from "./store.ts";
import { Thread } from "./thread.ts";
import { RESULT_MAX, clip, firstUserText, lastAgentText, matchOption } from "./roles.ts";
import type { PrSeen } from "./prwatch.ts";

export { Thread } from "./thread.ts";

export type AcpSessionSpec = {
  id: string;
  agent: string;
  command: string;
  args: string[];
  cwd: string;
  name?: string;
  parentId?: string;
  group?: string;
  git?: GitInfo;
  env: NodeJS.ProcessEnv;
  prompt?: string;
  task?: TaskLink;
  preface?: string;
  model?: string;
  startTimeoutMs?: number;
  custom?: boolean;
  relaunch?: () => Promise<{ command: string; args: string[] }>;
  mcpServers?: () => readonly McpServer[];
  browserMode?: () => BrowserMode;
  checkpoint?: (cwd: string, sessionId: string, turn: number, label: string) => Promise<void>;
  checkpointTimeoutMs?: number;
  restored?: {
    thread: Thread;
    createdAt: number;
    lastDataAt?: number;
    exitCode?: number;
    acpSessionId?: string;
    renamed?: boolean;
    pinned?: boolean;
    snoozed?: number;
    mcpOff?: string[];
    browserOn?: boolean;
    panelOn?: boolean;
    prWatch?: PrSeen;
    archived?: boolean;
  };
};

type Run = {
  child?: ChildProcess;
  conn?: acp.ClientConnection;
  sessionId?: string;
  replaying: boolean;
  killed: boolean;
  failure?: string;
  stderrTail: string;
  startTimer?: NodeJS.Timeout;
  over: boolean;
};

const newRun = (): Run => ({ replaying: false, killed: false, stderrTail: "", over: false });

export type TurnEnd = { ms: number; outcome: "ended" | "cancelled" | "failed"; idle: boolean };

const LABEL_MAX = 120;
const AUTH_REQUIRED = -32000;
const STDERR_KEEP = 4000;

function errorText(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { message?: unknown; data?: unknown };
    const data = e.data && typeof e.data === "object" ? (e.data as { details?: unknown; message?: unknown }) : undefined;
    const detail = typeof e.data === "string" ? e.data : data?.details ?? data?.message;
    const message = typeof e.message === "string" ? e.message : "";
    if (typeof detail === "string" && detail && !message.includes(detail)) return message ? `${message}: ${detail}` : detail;
    if (message) return message;
  }
  return String(err);
}

function isAuthError(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: unknown }).code === AUTH_REQUIRED;
}

export class AcpSession extends EventEmitter {
  readonly transport = "acp" as const;
  readonly id: string;
  readonly agent: string;
  command: string;
  args: string[];
  readonly cwd: string;
  name?: string;
  readonly parentId?: string;
  readonly group?: string;
  checks?: "passed" | "failed";
  readonly git?: GitInfo;
  readonly task?: TaskLink;
  private preface?: string;
  private wantModel?: string;
  readonly createdAt: number;
  readonly thread: Thread;

  status: SessionStatus = "starting";
  exitCode?: number;
  lastDataAt?: number;
  pinned?: boolean;
  snoozed?: number;
  mcpOff?: string[];
  browserOn?: boolean;
  panelOn?: boolean;
  private readonly browserModeOf?: () => BrowserMode;
  prWatch?: PrSeen;
  private canRestore = false;
  archived?: boolean;

  private readonly env: NodeJS.ProcessEnv;
  private readonly custom: boolean;
  private renamed = false;
  private readonly startTimeoutMs: number;
  private readonly relaunch?: () => Promise<{ command: string; args: string[] }>;
  private readonly mcpSource?: () => readonly McpServer[];
  private readonly checkpoint?: AcpSessionSpec["checkpoint"];
  private readonly checkpointTimeoutMs: number;
  private preparing?: { cancelled: boolean };
  private run: Run = newRun();
  private acpSessionId?: string;
  private readonly waiting = new Map<string, (outcome: acp.RequestPermissionOutcome) => void>();

  constructor(spec: AcpSessionSpec) {
    super();
    this.id = spec.id;
    this.agent = spec.agent;
    this.command = spec.command;
    this.args = spec.args;
    this.cwd = path.resolve(spec.cwd);
    this.name = spec.name;
    this.parentId = spec.parentId;
    this.group = spec.group;
    this.git = spec.git;
    this.task = spec.task;
    this.preface = spec.preface || undefined;
    this.wantModel = spec.model?.trim() || undefined;
    this.env = spec.env;
    this.custom = !!spec.custom;
    this.startTimeoutMs = spec.startTimeoutMs ?? 180_000;
    this.relaunch = spec.relaunch;
    this.mcpSource = spec.mcpServers;
    this.browserModeOf = spec.browserMode;
    this.checkpoint = spec.checkpoint;
    this.checkpointTimeoutMs = spec.checkpointTimeoutMs ?? 5000;

    const restored = spec.restored;
    this.thread = restored?.thread ?? new Thread();
    this.createdAt = restored?.createdAt ?? Date.now();
    this.thread.onChange = () => this.emit("change");

    if (restored) {
      this.status = "exited";
      this.exitCode = restored.exitCode ?? 0;
      this.lastDataAt = restored.lastDataAt;
      this.acpSessionId = restored.acpSessionId;
      this.renamed = !!restored.renamed;
      this.pinned = restored.pinned || undefined;
      this.snoozed = restored.snoozed && restored.snoozed > Date.now() ? restored.snoozed : undefined;
      this.mcpOff = restored.mcpOff?.length ? [...restored.mcpOff] : undefined;
      this.browserOn = restored.browserOn || undefined;
      this.panelOn = restored.panelOn || undefined;
      this.prWatch = restored.prWatch;
      this.archived = restored.archived || undefined;
      this.run.over = true;
      return;
    }
    if (!spec.restored && spec.prompt && this.giveBrowser(spec.prompt)) this.thread.notice("info", "Gave the agent a browser for this thread, because the message is about a website.");
    if (spec.prompt && spec.prompt.trim()) this.thread.enqueue(spec.prompt);
    this.launch(this.run, false);
  }

  get resumable(): boolean {
    return this.status === "exited" && this.acpSessionId !== undefined;
  }

  get workDir(): string {
    return this.git?.worktree ?? this.cwd;
  }

  private launch(run: Run, restore: boolean): void {
    let child: ChildProcess;
    try {
      child = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(this.command),
      });
    } catch (err) {
      queueMicrotask(() => this.finish(run, `Could not start ${this.agent}: ${errorText(err)}`));
      return;
    }
    run.child = child;
    const command = this.command;
    child.on("error", (err: NodeJS.ErrnoException) => {
      const why = err.code === "ENOENT" ? `${command} was not found` : errorText(err);
      this.finish(run, `Could not start ${this.agent}: ${why}`);
    });
    child.on("exit", (code, signal) => this.finish(run, this.exitReason(run, code, signal)));
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      run.stderrTail = (run.stderrTail + chunk).slice(-STDERR_KEEP);
    });

    run.startTimer = setTimeout(() => this.fail(run, `${this.agent} did not answer while starting`), this.startTimeoutMs);
    run.startTimer.unref();

    this.start(run, child, restore).catch((err) => {
      if (run.conn?.signal.aborted && !isAuthError(err)) return;
      const text = errorText(err);
      this.fail(
        run,
        isAuthError(err)
          ? `Not signed in to ${this.agent}: ${text}. Sign in from a terminal, then ${restore ? "send your message again" : "start a new session"}.`
          : `Could not start ${this.agent}: ${text}`
      );
    });
  }

  private async start(run: Run, child: ChildProcess, restore: boolean): Promise<void> {
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>
    );
    const app = acp
      .client({ name: "podyum" })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        if (run.over) return;
        if (run.sessionId && params.sessionId !== run.sessionId) return;
        if (!run.replaying) this.lastDataAt = Date.now();
        try {
          this.thread.apply(params.update, run.replaying);
        } catch {
        }
      })
      .onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) =>
        this.askPermission(run, params, signal)
      )
      .onRequest(acp.methods.client.fs.readTextFile, async ({ params }) => {
        if (!path.isAbsolute(params.path)) throw acp.RequestError.invalidParams(undefined, "path must be absolute");
        let content = await readFile(params.path, "utf8");
        if (params.line != null || params.limit != null) {
          const from = Math.max(0, (params.line ?? 1) - 1);
          const all = content.split("\n");
          content = all.slice(from, params.limit != null ? from + params.limit : undefined).join("\n");
        }
        return { content };
      })
      .onRequest(acp.methods.client.fs.writeTextFile, async ({ params }) => {
        if (!path.isAbsolute(params.path)) throw acp.RequestError.invalidParams(undefined, "path must be absolute");
        await writeFile(params.path, params.content);
        return {};
      });

    const conn = app.connect(stream);
    run.conn = conn;
    const lost = () => {
      setTimeout(() => {
        if (!run.over) this.stop(run, "SIGTERM");
      }, 500).unref();
    };
    conn.closed.then(lost, lost);
    const agent = conn.agent;

    const init = await agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientInfo: { name: "podyum", version: "0.1.0" },
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
    });
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) {
      throw new Error(`it speaks ACP version ${init.protocolVersion}, podyum needs ${acp.PROTOCOL_VERSION}`);
    }

    this.thread.setPromptImage(init.agentCapabilities?.promptCapabilities?.image === true);

    const mcpServers = this.mcpServers();
    const opened =
      (restore && this.acpSessionId ? await this.restoreSession(run, agent, init, this.acpSessionId, mcpServers) : undefined) ??
      (await this.newSession(run, agent, restore, mcpServers));
    clearTimeout(run.startTimer);
    if (run.over || this.status !== "starting") return;

    this.acpSessionId = run.sessionId;
    this.canRestore = !!(init.agentCapabilities?.sessionCapabilities?.resume || init.agentCapabilities?.loadSession);
    this.thread.setConfigOptions(opened.configOptions);
    this.thread.setModes(opened.modes);
    this.status = "running";
    this.emit("status", this.status);
    this.emit("change");
    await this.pickModel();
    if (run.over || this.status !== "running") return;
    this.drain();
  }

  private async pickModel(): Promise<void> {
    const wanted = this.wantModel;
    this.wantModel = undefined;
    if (!wanted) return;
    const option = this.thread.configOptions().find((o) => o.category === "model" || o.id === "model");
    const value = option && matchOption(option, wanted);
    if (!option || !value) {
      this.thread.notice("info", `${this.agent} offers no model matching "${wanted}"; it uses its default.`);
      return;
    }
    if (value === option.currentValue) return;
    try {
      await this.setConfig(option.id, value);
    } catch (err) {
      this.thread.notice("info", errorText(err));
    }
  }

  private async restoreSession(
    run: Run,
    agent: acp.ClientConnection["agent"],
    init: acp.InitializeResponse,
    sessionId: string,
    mcpServers: acp.McpServer[]
  ): Promise<SessionSetup | undefined> {
    const caps = init.agentCapabilities;
    const giveUp = (err: unknown) => {
      if (run.over || run.conn?.signal.aborted || isAuthError(err)) throw err;
    };
    run.sessionId = sessionId;
    if (caps?.sessionCapabilities?.resume) {
      try {
        return await agent.request(acp.methods.agent.session.resume, { sessionId, cwd: this.cwd, mcpServers });
      } catch (err) {
        giveUp(err);
      }
    }
    if (caps?.loadSession) {
      run.replaying = true;
      try {
        const res = await agent.request(acp.methods.agent.session.load, { sessionId, cwd: this.cwd, mcpServers });
        await new Promise((resolve) => setImmediate(resolve));
        return res ?? {};
      } catch (err) {
        giveUp(err);
      } finally {
        run.replaying = false;
      }
    }
    run.sessionId = undefined;
    return undefined;
  }

  private mcpServers(): acp.McpServer[] {
    try {
      const { servers, skipped } = resolveMcpServers(this.serverList(), this.cwd, this.env.PATH ?? "");
      for (const s of skipped) {
        this.thread.notice("info", `The MCP server "${s.name}" was skipped: ${s.command} was not found.`);
      }
      return servers;
    } catch {
      return [];
    }
  }

  private serverList(): McpServer[] {
    const mode = this.browserModeOf?.() ?? "off";
    const list = withBrowser(this.mcpSource?.() ?? [], mode, !!this.browserOn);
    if (this.panelOn) list.push(panelServer(this.env.PODYUM_SOCKET ?? "", this.id));
    return list.filter((s) => !this.mcpOff?.includes(s.id));
  }

  private giveBrowser(text: string): boolean {
    if (this.browserOn || (this.browserModeOf?.() ?? "off") !== "auto" || this.mcpOff?.includes(BROWSER_ID)) return false;
    if ((this.mcpSource?.() ?? []).some((s) => s.enabled && isPlaywright(s)) || !wantsBrowser(text)) return false;
    this.browserOn = true;
    this.emit("change");
    return true;
  }

  private async newSession(
    run: Run,
    agent: acp.ClientConnection["agent"],
    restore: boolean,
    mcpServers: acp.McpServer[]
  ): Promise<SessionSetup> {
    const session = await agent.request(acp.methods.agent.session.new, { cwd: this.cwd, mcpServers });
    run.sessionId = session.sessionId;
    if (restore && !run.over) {
      this.thread.notice(
        "info",
        `${this.agent} could not restore its memory of this thread. It continues from here without the earlier messages.`
      );
    }
    return session;
  }

  private wakePending = false;

  private wakeOnExit(): void {
    if (this.wakePending) return;
    this.wakePending = true;
    const go = (st: string) => {
      if (st !== "exited") return;
      this.off("status", go);
      this.wakePending = false;
      if (this.resumable && this.thread.queue.length) this.wake();
    };
    this.on("status", go);
  }

  wake(): void {
    if (this.status !== "exited") return;
    if (!this.resumable) throw new Error(this.thread.error || "This session cannot be started again");
    const run = newRun();
    this.run = run;
    this.status = "starting";
    this.exitCode = undefined;
    this.thread.reopen();
    this.emit("status", this.status);
    this.emit("change");

    const begin = async () => {
      if (this.relaunch) {
        const next = await this.relaunch();
        if (run.over) return;
        this.command = next.command;
        this.args = next.args;
      }
      this.launch(run, true);
    };
    begin().catch((err) => this.finish(run, `Could not start ${this.agent}: ${errorText(err)}`));
  }

  snapshot(since?: number): ThreadResponse {
    return this.thread.snapshot(since);
  }

  prompt(text: string, files: string[] = [], images: PromptImage[] = []): PromptResult {
    if (typeof text !== "string" || !text.trim()) throw new Error("The message is empty");
    if (this.status === "exited" && !this.resumable) throw new Error(this.thread.error || "This session has ended");
    if (images.length > 0 && this.status === "running" && !this.thread.promptImage) throw new Error(`${this.agent} does not accept images.`);

    if (this.archived) {
      this.archived = undefined;
      this.emit("change");
    }

    if (this.giveBrowser(text)) {
      if (this.status === "running" && !this.thread.activeTurn && this.canRestore && this.acpSessionId !== undefined) {
        this.thread.notice("info", "Gave the agent a browser for this thread. It starts again with it, in the same conversation.");
        this.thread.enqueue(text, files, images);
        const go = (s: string) => { if (s === "exited") { this.off("status", go); this.wake(); } };
        this.on("status", go);
        this.kill("SIGTERM");
        return { queued: true };
      }
      this.thread.notice("info", this.status === "exited" ? "Gave the agent a browser for this thread, because the message is about a website." : "This thread gets a browser the next time its agent starts.");
    }

    if (this.canSend() && this.thread.queue.length === 0) {
      this.send(text, files, images);
      return { queued: false };
    }
    this.thread.enqueue(text, files, images);
    if (this.status === "exited") this.wake();
    else if (this.run.killed) this.wakeOnExit();
    else this.drain();
    return { queued: true };
  }

  unqueue(queueId: string): void {
    if (!this.thread.unqueue(queueId)) throw new Error("That message is no longer in the queue");
  }

  resume(): void {
    if (this.status === "exited") this.wake();
    else this.drain();
  }

  rename(name: string): void {
    this.name = name;
    this.renamed = true;
    this.emit("change");
  }

  setPanel(on: boolean): void {
    if (!!this.panelOn === on) return;
    this.panelOn = on || undefined;
    if (this.status === "running" && !this.thread.activeTurn && this.canRestore && this.acpSessionId !== undefined) {
      this.kill("SIGTERM");
      this.thread.notice("info", on ? "The agent can now use the browser in your side panel. It picks it up with your next message, in the same conversation." : "The agent can no longer use the browser in your side panel.");
    } else this.thread.notice("info", on ? "The agent gets the browser in your side panel the next time it starts." : "The agent loses the side panel browser the next time it starts.");
    this.emit("change");
  }

  setMcpOff(ids: readonly string[]): void {
    const next = [...new Set(ids)].sort();
    if (next.join("\n") === (this.mcpOff ?? []).join("\n")) return;
    this.mcpOff = next.length ? next : undefined;
    if (this.status === "running" && !this.thread.activeTurn && this.canRestore && this.acpSessionId !== undefined) this.kill("SIGTERM");
    else if (this.status === "running") this.thread.notice("info", "The MCP servers of this thread change the next time its agent starts.");
    this.emit("change");
  }

  setPrWatch(seen: PrSeen | undefined): void {
    this.prWatch = seen;
    this.emit("change");
  }

  flag(pinned?: boolean, archived?: boolean, snoozed?: number | null): void {
    if (pinned !== undefined) this.pinned = pinned || undefined;
    if (snoozed !== undefined) this.snoozed = snoozed && snoozed > Date.now() ? snoozed : undefined;
    if (archived !== undefined) this.archived = archived || undefined;
    this.emit("change");
  }

  cancel(): void {
    this.thread.clearQueue();
    const run = this.run;
    if (this.preparing) this.preparing.cancelled = true;
    if (!this.thread.activeTurn || run.over || !run.conn || !run.sessionId) return;
    this.settleWaiting();
    this.thread.cancelPermissions();
    run.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId: run.sessionId }).catch(() => {});
  }

  permission(requestId: string, optionId: string | null): void {
    const answer = this.waiting.get(requestId);
    if (!answer) throw new Error("This permission request is no longer waiting for an answer");
    if (!this.thread.resolvePermission(requestId, optionId)) throw new Error("That is not one of the offered options");
    this.waiting.delete(requestId);
    answer(optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId });
  }

  async setConfig(configId: string, value: string): Promise<void> {
    const run = this.run;
    if (this.status !== "running" || !run.conn || !run.sessionId) {
      throw new Error(this.status === "exited" ? "This session has ended" : "The agent is still starting");
    }
    const option = this.thread.configOptions().find((o) => o.id === configId);
    if (!option) throw new Error(`This agent has no setting "${configId}"`);
    if (!option.options.some((o) => o.value === value)) throw new Error(`"${value}" is not available for ${option.name}`);
    try {
      if (configId === "mode" && this.thread.usesLegacyMode()) {
        await run.conn.agent.request(acp.methods.agent.session.setMode, {
          sessionId: run.sessionId,
          modeId: value,
        });
        this.thread.setCurrentMode(value);
      } else {
        const res = await run.conn.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: run.sessionId,
          configId,
          value,
        });
        if (res?.configOptions) this.thread.setConfigOptions(res.configOptions);
      }
    } catch (err) {
      throw new Error(`Could not change ${option.name}: ${errorText(err)}`);
    }
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    if (this.status === "exited") return;
    this.run.killed = true;
    this.stop(this.run, signal);
  }

  transcript(): string {
    const out: string[] = [];
    for (const item of this.thread.items) {
      if (item.kind === "message") out.push(`${item.role === "user" ? "> " : item.role === "thought" ? "~ " : ""}${item.text}`);
      else if (item.kind === "tool") out.push(`[${item.status}] ${item.title}${item.detail ? ` — ${item.detail}` : ""}`);
      else if (item.kind === "permission") out.push(`[permission] ${item.title} → ${item.resolved ?? "waiting"}`);
      else if (item.kind === "notice") out.push(`[${item.level}] ${item.text}`);
      else out.push(...item.entries.map((e) => `[plan:${e.status}] ${e.content}`));
    }
    return out.join("\n\n") + (out.length ? "\n" : "");
  }

  get pid(): number | undefined {
    return this.run.over ? undefined : this.run.child?.pid;
  }

  meta(): SessionMeta {
    const agentState: AgentState = this.thread.hasPendingPermission()
      ? "blocked"
      : this.thread.activeTurn
        ? "working"
        : "idle";
    return {
      id: this.id,
      agent: this.agent,
      command: this.command,
      args: this.args,
      cwd: this.cwd,
      name: this.name,
      parentId: this.parentId,
      ...(this.group ? { group: this.group } : {}),
      ...(this.checks ? { checks: this.checks } : {}),
      git: this.git,
      status: this.status,
      agentState,
      exitCode: this.exitCode,
      pid: this.pid,
      createdAt: this.createdAt,
      lastDataAt: this.lastDataAt,
      transport: "acp",
      title: this.renamed ? undefined : this.thread.title ?? (this.name ? undefined : this.thread.firstAsk()),
      activeTurn: this.thread.activeTurn,
      error: this.thread.error,
      resumable: this.resumable,
      ...(this.pinned ? { pinned: true } : {}),
      ...(this.snoozed && this.snoozed > Date.now() ? { snoozed: this.snoozed } : {}),
      ...(this.mcpOff ? { mcpOff: this.mcpOff } : {}),
      ...(this.browserOn ? { browserOn: true } : {}),
      ...(this.panelOn ? { panelOn: true } : {}),
      ...(this.prWatch ? { prWatch: true } : {}),
      ...(this.archived ? { archived: true } : {}),
      ...(this.task ? { task: this.taskInfo(this.task) } : {}),
    };
  }

  private taskInfo(task: TaskLink): SessionMeta["task"] {
    if (task.kind === "handoff") return task;
    const ask = firstUserText(this.thread.items);
    const result = lastAgentText(this.thread.items);
    return { ...task, ...(ask ? { ask: clip(ask, 600) } : {}), ...(result ? { result: clip(result, RESULT_MAX) } : {}) };
  }

  record(): StoredSession {
    const record: StoredSession = {
      version: STORE_VERSION,
      meta: { id: this.id, agent: this.agent, command: this.command, args: this.args, cwd: this.cwd, createdAt: this.createdAt },
      thread: this.thread.serialise(),
    };
    const meta = record.meta;
    if (this.custom) meta.custom = true;
    if (this.name) meta.name = this.name;
    if (this.renamed) meta.renamed = true;
    if (this.pinned) meta.pinned = true;
    if (this.snoozed && this.snoozed > Date.now()) meta.snoozed = this.snoozed;
    if (this.mcpOff) meta.mcpOff = this.mcpOff;
    if (this.browserOn) meta.browserOn = true;
    if (this.panelOn) meta.panelOn = true;
    if (this.prWatch) meta.prWatch = this.prWatch;
    if (this.archived) meta.archived = true;
    if (this.parentId) meta.parentId = this.parentId;
    if (this.group) meta.group = this.group;
    if (this.git) meta.git = this.git;
    if (this.lastDataAt !== undefined) meta.lastDataAt = this.lastDataAt;
    if (this.exitCode !== undefined) meta.exitCode = this.exitCode;
    if (this.task) meta.task = this.task;
    if (this.preface) meta.preface = this.preface;
    if (this.acpSessionId !== undefined) record.acpSessionId = this.acpSessionId;
    return record;
  }

  private canSend(): boolean {
    const run = this.run;
    return this.status === "running" && !run.over && !run.killed && !!run.conn && !!run.sessionId && !this.thread.activeTurn;
  }

  private drain(): void {
    if (!this.canSend()) return;
    const next = this.thread.dequeue();
    if (next) this.send(next.text, next.files ?? [], next.images ?? []);
  }

  private send(text: string, files: string[], images: PromptImage[]): void {
    const run = this.run;
    const withImages = this.thread.promptImage ? images : [];
    const preface = this.preface;
    this.preface = undefined;
    const prompt: acp.ContentBlock[] = [{ type: "text", text: preface ? `${preface}\n\n${text}` : text }];
    for (const image of withImages) prompt.push({ type: "image", mimeType: image.mime, data: image.data });
    for (const rel of files) {
      prompt.push({ type: "resource_link", uri: pathToFileURL(path.join(this.workDir, rel)).href, name: rel });
    }
    const turn = this.thread.userTurns() + 1;
    const startedAt = Date.now();
    this.thread.startTurn(text, withImages.length);
    if (withImages.length < images.length) {
      this.thread.notice("info", `The images were not sent: ${this.agent} does not accept images.`);
    }
    let outcome: TurnEnd["outcome"] = "failed";
    const done = () => {
      const end: TurnEnd = { ms: Date.now() - startedAt, outcome, idle: !this.thread.activeTurn };
      this.emit("turn", end);
    };
    const dispatch = () => {
      run
        .conn!.agent.request(acp.methods.agent.session.prompt, { sessionId: run.sessionId!, prompt })
        .then(
          (res) => {
            if (run.over) return;
            outcome = res.stopReason === "cancelled" ? "cancelled" : "ended";
            this.settleWaiting();
            this.thread.endTurn(res.stopReason);
            if (res.stopReason === "end_turn") this.drain();
          },
          (err) => {
            this.settleWaiting();
            if (run.over || run.failure || run.killed || run.conn?.signal.aborted) return;
            const message = errorText(err);
            this.thread.failTurn(isAuthError(err) ? `Not signed in to ${this.agent}: ${message}` : message);
          }
        )
        .finally(done);
    };
    if (!this.checkpoint) return dispatch();

    const preparing = { cancelled: false };
    this.preparing = preparing;
    void this.takeCheckpoint(turn, text).then(() => {
      if (this.preparing === preparing) this.preparing = undefined;
      if (run.over) return done();
      if (preparing.cancelled) {
        outcome = "cancelled";
        this.thread.endTurn("cancelled");
        return done();
      }
      dispatch();
    });
  }

  private takeCheckpoint(turn: number, text: string): Promise<void> {
    const flat = text.replace(/\s+/g, " ").trim();
    const label = flat.length > LABEL_MAX ? flat.slice(0, LABEL_MAX - 1) + "…" : flat;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.checkpointTimeoutMs);
      const settle = () => {
        clearTimeout(timer);
        resolve();
      };
      try {
        this.checkpoint!(this.workDir, this.id, turn, label).then(settle, settle);
      } catch {
        settle();
      }
    });
  }

  private askPermission(
    run: Run,
    params: acp.RequestPermissionRequest,
    signal: AbortSignal
  ): Promise<acp.RequestPermissionResponse> {
    if (run.over || run.replaying || signal.aborted) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    this.lastDataAt = Date.now();
    const id = this.thread.addPermission(params);
    const asked = this.thread.get(id);
    this.emit("needs", asked?.kind === "permission" ? asked.title : "");
    return new Promise((resolve) => {
      const answer = (outcome: acp.RequestPermissionOutcome) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ outcome });
      };
      const onAbort = () => {
        if (!this.waiting.delete(id)) return;
        this.thread.resolvePermission(id, null);
        answer({ outcome: "cancelled" });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiting.set(id, answer);
    });
  }

  private settleWaiting(): void {
    for (const [id, answer] of [...this.waiting]) {
      this.waiting.delete(id);
      answer({ outcome: "cancelled" });
    }
  }

  private exitReason(run: Run, code: number | null, signal: NodeJS.Signals | null): string {
    const how = signal ? `signal ${signal}` : `exit code ${code}`;
    const last = run.stderrTail.trim().split("\n").filter(Boolean).slice(-3).join("\n").slice(-600);
    return `${this.agent} stopped unexpectedly (${how})${last ? `: ${last}` : ""}`;
  }

  private fail(run: Run, message: string): void {
    if (run.over || run.killed) return;
    run.failure ??= message;
    const child = run.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) this.finish(run, message);
    else this.stop(run, "SIGTERM");
  }

  private stop(run: Run, signal: NodeJS.Signals): void {
    this.settleWaiting();
    try {
      run.conn?.close();
    } catch {
    }
    const child = run.child;
    if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      this.finish(run, "");
      return;
    }
    this.signalGroup(child, signal);
    if (signal !== "SIGKILL") {
      setTimeout(() => {
        if (!run.over) this.signalGroup(child, "SIGKILL");
      }, 2000).unref();
    }
  }

  private signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
      if (process.platform !== "win32" && child.pid !== undefined) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
      }
    }
  }

  private finish(run: Run, reason: string): void {
    if (run.over) return;
    run.over = true;
    clearTimeout(run.startTimer);
    if (this.run !== run) return;
    this.status = "exited";
    this.exitCode = run.killed ? 0 : 1;
    this.settleWaiting();
    this.thread.close(run.killed ? undefined : run.failure || reason || `${this.agent} stopped`);
    try {
      run.conn?.close();
    } catch {
    }
    this.emit("exit", this.exitCode);
    this.emit("status", this.status);
    this.emit("change");
  }
}

type SessionSetup = { configOptions?: acp.SessionConfigOption[] | null; modes?: acp.SessionModeState | null };
