import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentState, GitInfo, McpServer, PromptImage, PromptResult, SessionMeta, SessionStatus, TaskLink, ThreadResponse } from "../protocol.ts";
import { resolveMcpServers } from "../settings.ts";
import { STORE_VERSION, type StoredSession } from "./store.ts";
import { Thread } from "./thread.ts";
import { RESULT_MAX, clip, firstUserText, lastAgentText, matchOption } from "./roles.ts";
import type { PrSeen } from "./prwatch.ts";

export { Thread } from "./thread.ts";

export type AcpSessionSpec = {
  id: string;
  agent: string;
  /** The ACP server to launch; it speaks JSON-RPC on stdio. */
  command: string;
  args: string[];
  cwd: string;
  name?: string;
  parentId?: string;
  git?: GitInfo;
  env: NodeJS.ProcessEnv;
  /** First message, sent as soon as the session is ready. */
  prompt?: string;
  /** The thread this session works for or continues. */
  task?: TaskLink;
  /** Put in front of the next message sent to the agent, once. The thread shows the message without it. */
  preface?: string;
  /** Model to select before the first message: a value or part of a name the agent offers. */
  model?: string;
  /** How long `initialize` + `session/new` may take (an `npx` download counts). Default 3 minutes. */
  startTimeoutMs?: number;
  /** True when `command` was given by the caller instead of the catalog (kept in the session file). */
  custom?: boolean;
  /**
   * The launch command to use when the agent is started again. Asked on every
   * wake-up, because what the catalog resolves to can change (an update, an
   * uninstall). Default: the command the session was created with.
   */
  relaunch?: () => Promise<{ command: string; args: string[] }>;
  /**
   * The user's MCP servers. Asked every time the agent is started or woken; the
   * enabled ones whose command is found are handed to the agent.
   */
  mcpServers?: () => readonly McpServer[];
  /**
   * Called at the start of every turn, before the prompt is sent, with the
   * working folder, the session id, the turn number (1 for the first message)
   * and the start of the user's message. The turn waits for it, but no longer
   * than `checkpointTimeoutMs` (default 5 seconds), and starts whatever it does.
   */
  checkpoint?: (cwd: string, sessionId: string, turn: number, label: string) => Promise<void>;
  checkpointTimeoutMs?: number;
  /** A session read from disk. It starts dormant: no process until `wake()`. */
  restored?: {
    thread: Thread;
    createdAt: number;
    lastDataAt?: number;
    exitCode?: number;
    /** The agent's own session id; without one there is nothing to start again. */
    acpSessionId?: string;
    /** The user named this thread; see `renamed`. */
    renamed?: boolean;
    /** The user pinned/archived this thread. */
    pinned?: boolean;
    mcpOff?: string[];
    prWatch?: PrSeen;
    archived?: boolean;
  };
};

/** One life of the agent process. A session gets a new one each time it is woken. */
type Run = {
  child?: ChildProcess;
  conn?: acp.ClientConnection;
  /** The agent's session id once this process has the session open. */
  sessionId?: string;
  /** `session/load` is replaying history the thread already has. */
  replaying: boolean;
  killed: boolean;
  failure?: string;
  stderrTail: string;
  startTimer?: NodeJS.Timeout;
  /** The process is gone (or never started); nothing of this run may touch the session any more. */
  over: boolean;
};

const newRun = (): Run => ({ replaying: false, killed: false, stderrTail: "", over: false });

/** How a turn ended, for the `turn` event. `idle` is false when the next queued message was sent at once. */
export type TurnEnd = { ms: number; outcome: "ended" | "cancelled" | "failed"; idle: boolean };

const LABEL_MAX = 120;
const AUTH_REQUIRED = -32000;
const STDERR_KEEP = 4000;

/** A readable message from a JSON-RPC or process error. */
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

/**
 * One agent reached over the Agent Client Protocol: a stdio subprocess, a
 * JSON-RPC connection to it, and the thread built from its updates.
 *
 * The session outlives its agent process. When the process is gone (killed,
 * crashed, or the daemon restarted) and the agent once gave the session an id,
 * the session is `resumable`: `wake()` starts a new process and restores the
 * conversation in it.
 *
 * Emits `exit` (code) and `status` like the PTY session, `turn` (a `TurnEnd`)
 * when a turn ends, `needs` (the tool's title) when the agent starts waiting
 * for a permission, and `change` whenever something worth saving changed. Nothing here
 * throws out of an event handler: a launch failure, a crash or a broken pipe
 * ends up as `error` on the session and an error notice in the thread.
 */
export class AcpSession extends EventEmitter {
  readonly transport = "acp" as const;
  readonly id: string;
  readonly agent: string;
  command: string;
  args: string[];
  readonly cwd: string;
  name?: string;
  readonly parentId?: string;
  readonly git?: GitInfo;
  readonly task?: TaskLink;
  private preface?: string;
  private wantModel?: string;
  readonly createdAt: number;
  readonly thread: Thread;

  status: SessionStatus = "starting";
  exitCode?: number;
  lastDataAt?: number;
  /** The user pinned/archived this thread; stored with the thread, so it survives a restart. */
  pinned?: boolean;
  /** Ids of the user's MCP servers this thread does not get. */
  mcpOff?: string[];
  /** The pull request of this thread is watched; what the watch has seen so far (empty until its first look). */
  prWatch?: PrSeen;
  /** The running agent can open its session again in a new process. */
  private canRestore = false;
  archived?: boolean;

  private readonly env: NodeJS.ProcessEnv;
  private readonly custom: boolean;
  /** True once the user renamed the thread: the agent's title is then no longer shown. */
  private renamed = false;
  private readonly startTimeoutMs: number;
  private readonly relaunch?: () => Promise<{ command: string; args: string[] }>;
  private readonly mcpSource?: () => readonly McpServer[];
  private readonly checkpoint?: AcpSessionSpec["checkpoint"];
  private readonly checkpointTimeoutMs: number;
  /** The turn whose checkpoint is being taken; its prompt has not gone to the agent yet. */
  private preparing?: { cancelled: boolean };
  private run: Run = newRun();
  /** The agent's id for this conversation; kept across processes so it can be restored. */
  private acpSessionId?: string;
  /** Permission item id → the agent's waiting request. */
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
    this.git = spec.git;
    this.task = spec.task;
    this.preface = spec.preface || undefined;
    this.wantModel = spec.model?.trim() || undefined;
    this.env = spec.env;
    this.custom = !!spec.custom;
    this.startTimeoutMs = spec.startTimeoutMs ?? 180_000;
    this.relaunch = spec.relaunch;
    this.mcpSource = spec.mcpServers;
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
      this.mcpOff = restored.mcpOff?.length ? [...restored.mcpOff] : undefined;
      this.prWatch = restored.prWatch;
      this.archived = restored.archived || undefined;
      this.run.over = true;
      return;
    }
    // The first message waits in the queue until the session is ready.
    if (spec.prompt && spec.prompt.trim()) this.thread.enqueue(spec.prompt);
    this.launch(this.run, false);
  }

  /** The agent is not running but can be started again. */
  get resumable(): boolean {
    return this.status === "exited" && this.acpSessionId !== undefined;
  }

  /** The folder file paths in a prompt are relative to. */
  get workDir(): string {
    return this.git?.worktree ?? this.cwd;
  }

  // ---- starting the agent ------------------------------------------------------

  private launch(run: Run, restore: boolean): void {
    let child: ChildProcess;
    try {
      // Its own process group: adapters start the real agent CLI as a child, and
      // stopping only the adapter would leave that CLI running (see signalGroup).
      child = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      // Let the caller get the session back before it reports the failure.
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
    // A dying agent closes its pipes; without listeners EPIPE would be an uncaught exception.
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
      // A dead connection means the process is going away: its exit says more than "connection closed".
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
          // one odd update must not break the session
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
    // The agent closed its side. Normally its exit follows at once; if it lingers, end it.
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
    if (run.over || this.status !== "starting") return; // killed or failed meanwhile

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

  /** Select the model the session was created for, when the agent offers one that matches. Never fatal. */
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

  /**
   * Open the agent's existing session in a new process: `session/resume` when
   * the agent offers it, else `session/load`. Undefined when neither worked,
   * so the caller starts a fresh session instead.
   */
  private async restoreSession(
    run: Run,
    agent: acp.ClientConnection["agent"],
    init: acp.InitializeResponse,
    sessionId: string,
    mcpServers: acp.McpServer[]
  ): Promise<SessionSetup | undefined> {
    const caps = init.agentCapabilities;
    // A failed restore is not fatal unless the agent itself is gone or wants a sign-in.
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
      // The agent sends the whole conversation again; the thread already has it.
      run.replaying = true;
      try {
        const res = await agent.request(acp.methods.agent.session.load, { sessionId, cwd: this.cwd, mcpServers });
        // Replayed updates that arrived together with the answer are still being handed out.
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

  /** The user's enabled MCP servers for this start; one that cannot be found is skipped with a notice. */
  private mcpServers(): acp.McpServer[] {
    try {
      const { servers, skipped } = resolveMcpServers((this.mcpSource?.() ?? []).filter((s) => !this.mcpOff?.includes(s.id)), this.cwd, this.env.PATH ?? "");
      for (const s of skipped) {
        this.thread.notice("info", `The MCP server "${s.name}" was skipped: ${s.command} was not found.`);
      }
      return servers;
    } catch {
      return [];
    }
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

  /**
   * Start the agent again and restore the conversation. Returns as soon as
   * that has begun; `status` is "starting" until it is ready. When it fails
   * the session is back to "exited" with an error notice, and still resumable.
   */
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
        if (run.over) return; // killed while the launch command was looked up
        this.command = next.command;
        this.args = next.args;
      }
      this.launch(run, true);
    };
    begin().catch((err) => this.finish(run, `Could not start ${this.agent}: ${errorText(err)}`));
  }

  // ---- requests from the GUI -------------------------------------------------

  snapshot(since?: number): ThreadResponse {
    return this.thread.snapshot(since);
  }

  /**
   * Send a message. It starts a turn at once when the agent is idle; otherwise
   * it is queued and sent when the agent is ready for it (the running turn
   * ended, the session started, or a resumable session woke up — which this
   * call begins). `files` are paths relative to `workDir`, already checked;
   * so are `images`, which are refused when the agent does not take them.
   */
  prompt(text: string, files: string[] = [], images: PromptImage[] = []): PromptResult {
    if (typeof text !== "string" || !text.trim()) throw new Error("The message is empty");
    if (this.status === "exited" && !this.resumable) throw new Error(this.thread.error || "This session has ended");
    if (images.length > 0 && !this.thread.promptImage) throw new Error(`${this.agent} does not accept images.`);

    // A new message brings an archived thread back into the active list.
    if (this.archived) {
      this.archived = undefined;
      this.emit("change");
    }

    if (this.canSend() && this.thread.queue.length === 0) {
      this.send(text, files, images);
      return { queued: false };
    }
    this.thread.enqueue(text, files, images);
    if (this.status === "exited") this.wake();
    else this.drain();
    return { queued: true };
  }

  /** Remove one queued message. */
  unqueue(queueId: string): void {
    if (!this.thread.unqueue(queueId)) throw new Error("That message is no longer in the queue");
  }

  /** Wake a resumable session without sending anything new; queued messages go out once it is ready. */
  resume(): void {
    if (this.status === "exited") this.wake();
    else this.drain();
  }

  rename(name: string): void {
    this.name = name;
    this.renamed = true;
    this.emit("change");
  }

  /** Set the pin/archive flags (undefined leaves one as it is). Stored with the thread. */
  /**
   * Choose which of the user's MCP servers this thread goes without. An agent
   * gets its servers when it starts, so an idle one is stopped here: the next
   * message starts it again, in the same conversation, with the new set.
   */
  setMcpOff(ids: readonly string[]): void {
    const next = [...new Set(ids)].sort();
    if (next.join("\n") === (this.mcpOff ?? []).join("\n")) return;
    this.mcpOff = next.length ? next : undefined;
    if (this.status === "running" && !this.thread.activeTurn && this.canRestore && this.acpSessionId !== undefined) this.kill("SIGTERM");
    else if (this.status === "running") this.thread.notice("info", "The MCP servers of this thread change the next time its agent starts.");
    this.emit("change");
  }

  /** Start or stop watching the pull request, or record what the watch has seen. */
  setPrWatch(seen: PrSeen | undefined): void {
    this.prWatch = seen;
    this.emit("change");
  }

  flag(pinned?: boolean, archived?: boolean): void {
    if (pinned !== undefined) this.pinned = pinned || undefined;
    if (archived !== undefined) this.archived = archived || undefined;
    this.emit("change");
  }

  /** Stop the running turn and drop the queue. The agent answers the prompt with `cancelled`. */
  cancel(): void {
    this.thread.clearQueue();
    const run = this.run;
    // The prompt of this turn is not with the agent yet: it is simply not sent.
    if (this.preparing) this.preparing.cancelled = true;
    if (!this.thread.activeTurn || run.over || !run.conn || !run.sessionId) return;
    this.settleWaiting();
    this.thread.cancelPermissions();
    run.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId: run.sessionId }).catch(() => {});
  }

  /** Answer a permission item. `optionId` null cancels the request. */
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

  /** Plain-text view of the thread, so `podyum logs` and the TUI preview show something. */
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
      git: this.git,
      status: this.status,
      agentState,
      exitCode: this.exitCode,
      pid: this.pid,
      createdAt: this.createdAt,
      lastDataAt: this.lastDataAt,
      transport: "acp",
      // A name the user gave wins over the title the agent suggests.
      title: this.renamed ? undefined : this.thread.title,
      activeTurn: this.thread.activeTurn,
      error: this.thread.error,
      resumable: this.resumable,
      ...(this.pinned ? { pinned: true } : {}),
      ...(this.mcpOff ? { mcpOff: this.mcpOff } : {}),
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

  /** What the store writes for this session. It shares the live thread: turn it into JSON at once. */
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
    if (this.mcpOff) meta.mcpOff = this.mcpOff;
    if (this.prWatch) meta.prWatch = this.prWatch;
    if (this.archived) meta.archived = true;
    if (this.parentId) meta.parentId = this.parentId;
    if (this.git) meta.git = this.git;
    if (this.lastDataAt !== undefined) meta.lastDataAt = this.lastDataAt;
    if (this.exitCode !== undefined) meta.exitCode = this.exitCode;
    if (this.task) meta.task = this.task;
    if (this.preface) meta.preface = this.preface;
    if (this.acpSessionId !== undefined) record.acpSessionId = this.acpSessionId;
    return record;
  }

  // ---- internals -------------------------------------------------------------

  /** The agent can take a prompt right now. */
  private canSend(): boolean {
    const run = this.run;
    return this.status === "running" && !run.over && !!run.conn && !!run.sessionId && !this.thread.activeTurn;
  }

  /** Send the oldest queued message when the agent is free. */
  private drain(): void {
    if (!this.canSend()) return;
    const next = this.thread.dequeue();
    if (next) this.send(next.text, next.files ?? [], next.images ?? []);
  }

  /** Start a turn. The caller checked `canSend()`. */
  private send(text: string, files: string[], images: PromptImage[]): void {
    const run = this.run;
    // A queued message can outlive the agent that accepted its images (a wake with another version).
    const withImages = this.thread.promptImage ? images : [];
    // The preface goes to the agent with this message; the thread shows only the message.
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
            // Only a turn that ended normally sends the next message; after a stop, a refusal or a limit the queue waits.
            if (res.stopReason === "end_turn") this.drain();
          },
          (err) => {
            this.settleWaiting();
            // When the agent died, finish() reports it; this would only repeat it.
            if (run.over || run.failure || run.killed || run.conn?.signal.aborted) return;
            const message = errorText(err);
            this.thread.failTurn(isAuthError(err) ? `Not signed in to ${this.agent}: ${message}` : message);
          }
        )
        .finally(done);
    };
    if (!this.checkpoint) return dispatch();

    // The checkpoint comes first; the turn already counts as running, so nothing else is sent meanwhile.
    const preparing = { cancelled: false };
    this.preparing = preparing;
    void this.takeCheckpoint(turn, text).then(() => {
      if (this.preparing === preparing) this.preparing = undefined;
      if (run.over) return done(); // the agent went away meanwhile; finish() closed the turn
      if (preparing.cancelled) {
        outcome = "cancelled";
        this.thread.endTurn("cancelled");
        return done();
      }
      dispatch();
    });
  }

  /** Run the checkpoint hook: at most `checkpointTimeoutMs`, and no failure of it reaches the turn. */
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

  /** Answer every waiting permission request with "cancelled". */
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

  /** The session cannot continue: remember why and stop the process. */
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
      // already closed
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

  /** Signal the agent and everything it started (its process group), else just the agent. */
  private signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
      if (process.platform !== "win32" && child.pid !== undefined) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // already gone
      }
    }
  }

  /** The agent process of `run` is gone (or never started). Runs once per run. */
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
      // already closed
    }
    this.emit("exit", this.exitCode);
    this.emit("status", this.status);
    this.emit("change");
  }
}

/** What `session/new`, `session/load` and `session/resume` all answer with. */
type SessionSetup = { configOptions?: acp.SessionConfigOption[] | null; modes?: acp.SessionModeState | null };
