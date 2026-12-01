import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentState, GitInfo, SessionMeta, SessionStatus, ThreadResponse } from "../protocol.ts";
import { Thread } from "./thread.ts";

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
  /** How long `initialize` + `session/new` may take (an `npx` download counts). Default 3 minutes. */
  startTimeoutMs?: number;
};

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
 * Emits `exit` (code) and `status` like the PTY session. Nothing here throws
 * out of an event handler: a launch failure, a crash or a broken pipe ends up
 * as `error` on the session and an error notice in the thread.
 */
export class AcpSession extends EventEmitter {
  readonly transport = "acp" as const;
  readonly id: string;
  readonly agent: string;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly name?: string;
  readonly parentId?: string;
  readonly git?: GitInfo;
  readonly createdAt = Date.now();
  readonly thread = new Thread();

  status: SessionStatus = "starting";
  exitCode?: number;
  lastDataAt?: number;

  private child?: ChildProcess;
  private conn?: acp.ClientConnection;
  private acpSessionId?: string;
  /** Permission item id → the agent's waiting request. */
  private readonly waiting = new Map<string, (outcome: acp.RequestPermissionOutcome) => void>();
  private killed = false;
  private failure?: string;
  private stderrTail = "";
  private startTimer?: NodeJS.Timeout;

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

    let child: ChildProcess;
    try {
      // Its own process group: adapters start the real agent CLI as a child, and
      // stopping only the adapter would leave that CLI running (see signalGroup).
      child = spawn(spec.command, spec.args, {
        cwd: this.cwd,
        env: spec.env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      // Let the caller get the session back before it reports the failure.
      queueMicrotask(() => this.finish(`Could not start ${this.agent}: ${errorText(err)}`));
      return;
    }
    this.child = child;
    child.on("error", (err: NodeJS.ErrnoException) => {
      const why = err.code === "ENOENT" ? `${spec.command} was not found` : errorText(err);
      this.finish(`Could not start ${this.agent}: ${why}`);
    });
    child.on("exit", (code, signal) => this.finish(this.exitReason(code, signal)));
    // A dying agent closes its pipes; without listeners EPIPE would be an uncaught exception.
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_KEEP);
    });

    this.startTimer = setTimeout(
      () => this.fail(`${this.agent} did not answer while starting`),
      spec.startTimeoutMs ?? 180_000
    );
    this.startTimer.unref();

    this.start(child, spec.prompt).catch((err) => {
      // A dead connection means the process is going away: its exit says more than "connection closed".
      if (this.conn?.signal.aborted && !isAuthError(err)) return;
      const text = errorText(err);
      this.fail(
        isAuthError(err)
          ? `Not signed in to ${this.agent}: ${text}. Sign in from a terminal, then start a new session.`
          : `Could not start ${this.agent}: ${text}`
      );
    });
  }

  private async start(child: ChildProcess, firstPrompt?: string): Promise<void> {
    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>
    );
    const app = acp
      .client({ name: "maestro" })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        if (this.acpSessionId && params.sessionId !== this.acpSessionId) return;
        this.lastDataAt = Date.now();
        try {
          this.thread.apply(params.update);
        } catch {
          // one odd update must not break the session
        }
      })
      .onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) =>
        this.askPermission(params, signal)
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
    this.conn = conn;
    // The agent closed its side. Normally its exit follows at once; if it lingers, end it.
    const lost = () => {
      setTimeout(() => {
        if (this.status !== "exited") this.stop("SIGTERM");
      }, 500).unref();
    };
    conn.closed.then(lost, lost);
    const agent = conn.agent;

    const init = await agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientInfo: { name: "maestro", version: "0.1.0" },
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
    });
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) {
      throw new Error(`it speaks ACP version ${init.protocolVersion}, maestro needs ${acp.PROTOCOL_VERSION}`);
    }
    const session = await agent.request(acp.methods.agent.session.new, { cwd: this.cwd, mcpServers: [] });
    clearTimeout(this.startTimer);
    if (this.status !== "starting") return; // killed or failed meanwhile

    this.acpSessionId = session.sessionId;
    this.thread.setConfigOptions(session.configOptions);
    this.thread.setModes(session.modes);
    this.status = "running";
    this.emit("status", this.status);

    if (firstPrompt && firstPrompt.trim()) {
      try {
        this.prompt(firstPrompt);
      } catch (err) {
        this.thread.notice("error", errorText(err));
      }
    }
  }

  // ---- requests from the GUI -------------------------------------------------

  snapshot(since?: number): ThreadResponse {
    return this.thread.snapshot(since);
  }

  /** Start a turn. Returns once the prompt is accepted; the turn runs on. */
  prompt(text: string): void {
    if (this.status === "exited") throw new Error(this.thread.error || "This session has ended");
    if (this.status !== "running" || !this.conn || !this.acpSessionId) {
      throw new Error("The agent is still starting");
    }
    if (this.thread.activeTurn) throw new Error("A turn is already running");
    if (!text.trim()) throw new Error("The message is empty");

    this.thread.startTurn(text);
    this.conn.agent
      .request(acp.methods.agent.session.prompt, {
        sessionId: this.acpSessionId,
        prompt: [{ type: "text", text }],
      })
      .then(
        (res) => {
          this.settleWaiting();
          this.thread.endTurn(res.stopReason);
        },
        (err) => {
          this.settleWaiting();
          // When the agent died, finish() reports it; this would only repeat it.
          if (this.status === "exited" || this.failure || this.killed || this.conn?.signal.aborted) return;
          const text = errorText(err);
          this.thread.failTurn(isAuthError(err) ? `Not signed in to ${this.agent}: ${text}` : text);
        }
      )
      .finally(() => this.emit("turn"));
  }

  /** Stop the running turn. The agent answers the prompt with `cancelled`. */
  cancel(): void {
    if (!this.thread.activeTurn || !this.conn || !this.acpSessionId) return;
    this.settleWaiting();
    this.thread.cancelPermissions();
    this.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.acpSessionId }).catch(() => {});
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
    if (this.status !== "running" || !this.conn || !this.acpSessionId) {
      throw new Error(this.status === "exited" ? "This session has ended" : "The agent is still starting");
    }
    const option = this.thread.configOptions().find((o) => o.id === configId);
    if (!option) throw new Error(`This agent has no setting "${configId}"`);
    if (!option.options.some((o) => o.value === value)) throw new Error(`"${value}" is not available for ${option.name}`);
    try {
      if (configId === "mode" && this.thread.usesLegacyMode()) {
        await this.conn.agent.request(acp.methods.agent.session.setMode, {
          sessionId: this.acpSessionId,
          modeId: value,
        });
        this.thread.setCurrentMode(value);
      } else {
        const res = await this.conn.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId: this.acpSessionId,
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
    this.killed = true;
    this.stop(signal);
  }

  /** Plain-text view of the thread, so `maestro logs` and the TUI preview show something. */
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
    return this.child?.pid;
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
      title: this.thread.title,
      activeTurn: this.thread.activeTurn,
      error: this.thread.error,
    };
  }

  // ---- internals -------------------------------------------------------------

  private askPermission(
    params: acp.RequestPermissionRequest,
    signal: AbortSignal
  ): Promise<acp.RequestPermissionResponse> {
    if (this.status === "exited" || signal.aborted) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    this.lastDataAt = Date.now();
    const id = this.thread.addPermission(params);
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

  private exitReason(code: number | null, signal: NodeJS.Signals | null): string {
    const how = signal ? `signal ${signal}` : `exit code ${code}`;
    const last = this.stderrTail.trim().split("\n").filter(Boolean).slice(-3).join("\n").slice(-600);
    return `${this.agent} stopped unexpectedly (${how})${last ? `: ${last}` : ""}`;
  }

  /** The session cannot continue: remember why and stop the process. */
  private fail(message: string): void {
    if (this.status === "exited" || this.killed) return;
    this.failure ??= message;
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) this.finish(message);
    else this.stop("SIGTERM");
  }

  private stop(signal: NodeJS.Signals): void {
    this.settleWaiting();
    try {
      this.conn?.close();
    } catch {
      // already closed
    }
    const child = this.child;
    if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      this.finish("");
      return;
    }
    this.signalGroup(child, signal);
    if (signal !== "SIGKILL") {
      setTimeout(() => {
        if (this.status !== "exited") this.signalGroup(child, "SIGKILL");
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

  /** The agent process is gone (or never started). Runs once. */
  private finish(reason: string): void {
    if (this.status === "exited") return;
    clearTimeout(this.startTimer);
    this.status = "exited";
    this.exitCode = this.killed ? 0 : 1;
    this.settleWaiting();
    this.thread.close(this.killed ? undefined : this.failure || reason || `${this.agent} stopped`);
    try {
      this.conn?.close();
    } catch {
      // already closed
    }
    this.emit("exit", this.exitCode);
    this.emit("status", this.status);
  }
}
