import { EventEmitter } from "node:events";
import * as pty from "node-pty";
import type { SessionMeta, SessionStatus } from "../protocol.ts";

const MAX_BUFFER = 256 * 1024; // keep the last 256KB of PTY output per session

export type SessionSpec = {
  id: string;
  agent: string;
  command: string;
  args: string[];
  cwd: string;
  name?: string;
  parentId?: string;
  cols: number;
  rows: number;
  env: NodeJS.ProcessEnv;
};

/**
 * One agent running inside a PTY. Emits `data` (string chunk), `exit` (code),
 * and `status` (SessionStatus). Buffers recent output for late subscribers.
 */
export class AgentSession extends EventEmitter {
  readonly id: string;
  readonly agent: string;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly name?: string;
  readonly parentId?: string;
  readonly createdAt = Date.now();

  status: SessionStatus = "starting";
  exitCode?: number;
  lastDataAt?: number;

  private readonly term: pty.IPty;
  private buffer = "";

  constructor(spec: SessionSpec) {
    super();
    this.id = spec.id;
    this.agent = spec.agent;
    this.command = spec.command;
    this.args = spec.args;
    this.cwd = spec.cwd;
    this.name = spec.name;
    this.parentId = spec.parentId;

    this.term = pty.spawn(spec.command, spec.args, {
      name: "xterm-256color",
      cols: spec.cols,
      rows: spec.rows,
      cwd: spec.cwd,
      env: spec.env as Record<string, string>,
    });
    this.status = "running";

    this.term.onData((chunk) => {
      this.lastDataAt = Date.now();
      this.buffer += chunk;
      if (this.buffer.length > MAX_BUFFER) {
        this.buffer = this.buffer.slice(this.buffer.length - MAX_BUFFER);
      }
      this.emit("data", chunk);
    });

    this.term.onExit(({ exitCode }) => {
      this.status = "exited";
      this.exitCode = exitCode;
      this.emit("exit", exitCode);
      this.emit("status", this.status);
    });
  }

  get pid(): number {
    return this.term.pid;
  }

  write(data: string): void {
    this.term.write(data);
  }

  resize(cols: number, rows: number): void {
    try {
      this.term.resize(cols, rows);
    } catch {
      // terminal may have exited
    }
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    try {
      this.term.kill(signal);
    } catch {
      // already gone
    }
    // Interactive shells/agents may ignore SIGTERM; escalate to SIGKILL.
    if (signal !== "SIGKILL") {
      setTimeout(() => {
        if (this.status !== "exited") {
          try {
            this.term.kill("SIGKILL");
          } catch {
            // already gone
          }
        }
      }, 2000).unref();
    }
  }

  /** Buffered output; `tail` limits to the last N characters. */
  snapshot(tail?: number): string {
    if (tail && tail > 0 && this.buffer.length > tail) {
      return this.buffer.slice(this.buffer.length - tail);
    }
    return this.buffer;
  }

  meta(): SessionMeta {
    return {
      id: this.id,
      agent: this.agent,
      command: this.command,
      args: this.args,
      cwd: this.cwd,
      name: this.name,
      parentId: this.parentId,
      status: this.status,
      exitCode: this.exitCode,
      pid: this.pid,
      createdAt: this.createdAt,
      lastDataAt: this.lastDataAt,
    };
  }
}
