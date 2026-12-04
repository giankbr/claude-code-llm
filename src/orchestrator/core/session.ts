import { EventEmitter } from "node:events";
import * as pty from "node-pty";
import XtermHeadless from "@xterm/headless";
import XtermSerialize from "@xterm/addon-serialize";
import type { AgentState, GitInfo, SessionMeta, SessionStatus } from "../protocol.ts";

const { Terminal } = XtermHeadless as unknown as { Terminal: new (opts: unknown) => XtermTerminal };
const { SerializeAddon } = XtermSerialize as unknown as { SerializeAddon: new () => XtermSerializeAddon };

type XtermTerminal = {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  loadAddon(addon: unknown): void;
  dispose(): void;
};
type XtermSerializeAddon = { serialize(opts?: { scrollback?: number }): string };

const MAX_BUFFER = 256 * 1024;

const OSC_7501 = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const OSC_7501_START = "\x1b]7501;";

const KNOWN_STATES: Record<string, AgentState> = {
  working: "working",
  busy: "working",
  done: "done",
  idle: "idle",
  blocked: "blocked",
  waiting: "blocked",
};

export type SessionSpec = {
  id: string;
  agent: string;
  command: string;
  args: string[];
  cwd: string;
  name?: string;
  parentId?: string;
  git?: GitInfo;
  attachedTo?: string;
  cols: number;
  rows: number;
  env: NodeJS.ProcessEnv;
};

export class AgentSession extends EventEmitter {
  readonly transport = "pty" as const;
  readonly id: string;
  readonly agent: string;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  name?: string;
  readonly parentId?: string;
  readonly git?: GitInfo;
  readonly attachedTo?: string;
  readonly createdAt = Date.now();

  status: SessionStatus = "starting";
  exitCode?: number;
  lastDataAt?: number;
  agentState?: AgentState;
  pinned?: boolean;
  archived?: boolean;

  private cols: number;
  private rows: number;

  private readonly term: pty.IPty;
  private buffer = "";
  private oscPending = "";
  private readonly emu: XtermTerminal;
  private readonly ser: XtermSerializeAddon;

  constructor(spec: SessionSpec) {
    super();
    this.id = spec.id;
    this.agent = spec.agent;
    this.command = spec.command;
    this.args = spec.args;
    this.cwd = spec.cwd;
    this.name = spec.name;
    this.parentId = spec.parentId;
    this.git = spec.git;
    this.attachedTo = spec.attachedTo;
    this.cols = spec.cols;
    this.rows = spec.rows;

    this.term = pty.spawn(spec.command, spec.args, {
      name: "xterm-256color",
      cols: spec.cols,
      rows: spec.rows,
      cwd: spec.cwd,
      env: spec.env as Record<string, string>,
    });
    this.status = "running";

    this.emu = new Terminal({ cols: spec.cols, rows: spec.rows, allowProposedApi: true, scrollback: 1000 });
    this.ser = new SerializeAddon();
    this.emu.loadAddon(this.ser);

    this.term.onData((chunk) => {
      this.lastDataAt = Date.now();
      this.emu.write(chunk);
      const clean = this.extractOsc(chunk);
      if (!clean) return;
      this.buffer += clean;
      if (this.buffer.length > MAX_BUFFER) {
        this.buffer = this.buffer.slice(this.buffer.length - MAX_BUFFER);
      }
      this.emit("data", clean);
    });

    this.term.onExit(({ exitCode }) => {
      this.status = "exited";
      this.exitCode = exitCode;
      this.emit("exit", exitCode);
      this.emit("status", this.status);
    });
  }

  dispose(): void {
    try {
      this.emu.dispose();
    } catch {
    }
  }

  private extractOsc(chunk: string): string {
    let data = this.oscPending + chunk;
    this.oscPending = "";

    OSC_7501.lastIndex = 0;
    data = data.replace(OSC_7501, (_m, params: string) => {
      this.applyOsc(params);
      return "";
    });

    const start = data.lastIndexOf(OSC_7501_START);
    if (start !== -1 && !/\x07|\x1b\\/.test(data.slice(start))) {
      this.oscPending = data.slice(start);
      data = data.slice(0, start);
    }
    return data;
  }

  private applyOsc(params: string): void {
    for (const part of params.split(":")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const key = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim().toLowerCase();
      if (key === "state") {
        const mapped = KNOWN_STATES[value];
        if (mapped && mapped !== this.agentState) {
          this.agentState = mapped;
          this.emit("agentstate", mapped);
        }
      }
    }
  }

  get pid(): number {
    return this.term.pid;
  }

  write(data: string): void {
    this.term.write(data);
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    try {
      this.term.resize(cols, rows);
      this.emu.resize(cols, rows);
    } catch {
    }
  }

  screen(): string {
    try {
      return this.ser.serialize({ scrollback: 400 });
    } catch {
      return this.buffer;
    }
  }

  streamSnapshot(): { d: string; cols: number; rows: number } {
    return { d: this.screen(), cols: this.cols, rows: this.rows };
  }

  flag(pinned?: boolean, archived?: boolean, _snoozed?: number | null): void {
    if (pinned !== undefined) this.pinned = pinned;
    if (archived !== undefined) this.archived = archived;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    try {
      if (process.platform === "win32") this.term.kill();
      else this.term.kill(signal);
    } catch {
    }
    if (signal !== "SIGKILL") {
      setTimeout(() => {
        if (this.status !== "exited") {
          try {
            if (process.platform === "win32") this.term.kill();
            else this.term.kill("SIGKILL");
          } catch {
          }
        }
      }, 2000).unref();
    }
  }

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
      git: this.git,
      status: this.status,
      agentState: this.agentState,
      exitCode: this.exitCode,
      pid: this.pid,
      createdAt: this.createdAt,
      lastDataAt: this.lastDataAt,
      transport: "pty",
      attachedTo: this.attachedTo,
      ...(this.pinned ? { pinned: true } : {}),
      ...(this.archived ? { archived: true } : {}),
    };
  }
}
