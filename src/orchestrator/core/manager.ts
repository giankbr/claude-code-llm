import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { AgentSession } from "./session.ts";
import { AcpSession } from "./acp-session.ts";
import { listAgents, resolveAcpLaunch } from "./catalog.ts";
import type { AgentInfo, SessionMeta, SpawnOptions } from "../protocol.ts";
import { BIN_DIR, COUNTER_PATH, SOCKET_PATH, STATE_DIR } from "../paths.ts";

/** Frame a child's message the way it lands in the parent's input (hc-style). */
function frameReport(from: Session, text: string): string {
  const label = from.name ? `${from.id} ${from.name}` : from.id;
  return `\n<maestro from="${label}">\n${text}\n</maestro>\n`;
}

/** A session of either transport. */
export type Session = AgentSession | AcpSession;

/** Built-in agent presets. `command` is resolved from PATH at spawn time. */
const PRESETS: Record<string, { command: string; args: string[] }> = {
  claude: { command: "claude", args: [] },
  codex: { command: "codex", args: [] },
  opencode: { command: "opencode", args: [] },
  bash: { command: process.env.SHELL || "bash", args: [] },
};

const CLAUDE_SESSION_FLAGS = new Set(["--session-id", "--resume", "-r", "--continue", "-c"]);

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private counter = 0;

  constructor() {
    if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    this.counter = this.loadCounter();
  }

  private loadCounter(): number {
    try {
      const raw = JSON.parse(readFileSync(COUNTER_PATH, "utf8")) as { counter?: number };
      return typeof raw.counter === "number" ? raw.counter : 0;
    } catch {
      return 0;
    }
  }

  private saveCounter(): void {
    try {
      writeFileSync(COUNTER_PATH, JSON.stringify({ counter: this.counter }));
    } catch {
      // non-fatal
    }
  }

  /** `t1`, `t2`, ... — ids match the `hc`-style tab naming for familiarity. */
  private nextId(): string {
    this.counter += 1;
    this.saveCounter();
    return `t${this.counter}`;
  }

  private resolve(options: SpawnOptions): { agent: string; command: string; args: string[] } {
    if (options.command) {
      return {
        agent: options.agent || options.command,
        command: options.command,
        args: options.args || [],
      };
    }
    const name = options.agent || "bash";
    const preset = PRESETS[name];
    if (!preset) {
      throw new Error(
        `Unknown agent "${name}". Presets: ${Object.keys(PRESETS).join(", ")}. Or pass a raw command.`
      );
    }
    const args = [...preset.args, ...(options.args || [])];
    // Give claude a known session id so its transcript can be found and shown
    // as chat. Left alone when the caller picks or resumes a session.
    if (name === "claude" && !args.some((a) => CLAUDE_SESSION_FLAGS.has(a))) {
      args.push("--session-id", randomUUID());
    }
    return { agent: name, command: preset.command, args };
  }

  /** Env of every session: lets the agent inside drive the orchestrator. */
  private sessionEnv(id: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...(extra || {}),
      MAESTRO_SESSION: id,
      MAESTRO_SOCKET: SOCKET_PATH,
      PATH: `${BIN_DIR}:${process.env.PATH || ""}`,
    };
  }

  async spawn(options: SpawnOptions): Promise<Session> {
    const session = options.transport === "acp" ? await this.spawnAcp(options) : this.spawnPty(options);
    this.sessions.set(session.id, session);

    // When a child exits, notify its parent (T3 "lineage" awareness).
    if (session.parentId) {
      session.on("exit", (code: number) => {
        const label = session.name ? `${session.id} ${session.name}` : session.id;
        this.deliver(session.parentId!, `\n<maestro from="${label}" event="exit" code="${code}"/>\n`, true);
      });
    }
    return session;
  }

  private spawnPty(options: SpawnOptions): AgentSession {
    const { agent, command, args } = this.resolve(options);
    const id = this.nextId();
    const session = new AgentSession({
      id,
      agent,
      command,
      args,
      cwd: options.cwd || process.cwd(),
      name: options.name,
      parentId: options.parentId,
      git: options.git,
      cols: options.cols || 120,
      rows: options.rows || 32,
      env: { ...this.sessionEnv(id, options.env), TERM: "xterm-256color" },
    });
    // A terminal has no "ready" signal: type the first message once the program
    // has printed something (or after a short wait), not into a blank screen.
    const first = options.prompt?.trim();
    if (first) {
      let sent = false;
      const type = () => {
        if (sent || session.status === "exited") return;
        sent = true;
        session.write(first + "\r");
      };
      session.once("data", () => setTimeout(type, 300).unref());
      setTimeout(type, 3000).unref();
    }
    return session;
  }

  /** Structured session: the catalog's ACP launch command, or a raw ACP server command. */
  private async spawnAcp(options: SpawnOptions): Promise<AcpSession> {
    const agent = options.agent || options.command;
    if (!agent) throw new Error("No agent given");
    const launch = options.command
      ? { command: options.command, args: options.args || [] }
      : await resolveAcpLaunch(agent);
    const id = this.nextId();
    return new AcpSession({
      id,
      agent,
      command: launch.command,
      args: launch.args,
      cwd: options.cwd || process.cwd(),
      name: options.name,
      parentId: options.parentId,
      git: options.git,
      prompt: options.prompt,
      env: this.sessionEnv(id, options.env),
    });
  }

  /** Put text into a session's input: PTY stdin, or a new turn for a structured session. */
  private deliver(sessionId: string, text: string, quiet = false): void {
    const target = this.sessions.get(sessionId);
    if (!target) {
      if (quiet) return;
      throw new Error(`Parent ${sessionId} is gone`);
    }
    try {
      if (target instanceof AcpSession) target.prompt(text.trim());
      else if (target.status === "running" || !quiet) target.write(text);
    } catch (err) {
      if (!quiet) throw err;
    }
  }

  /** Deliver a child's report into its parent session's input. */
  report(fromSessionId: string, text: string): void {
    const from = this.sessions.get(fromSessionId);
    if (!from) throw new Error(`No session ${fromSessionId}`);
    if (!from.parentId) throw new Error(`Session ${fromSessionId} has no parent`);
    this.deliver(from.parentId, frameReport(from, text));
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  private need(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`No session ${id}`);
    return session;
  }

  /** The PTY session `id`, or an error naming why not. */
  pty(id: string): AgentSession {
    const session = this.need(id);
    if (!(session instanceof AgentSession)) throw new Error("Not a terminal session");
    return session;
  }

  /** The structured (ACP) session `id`, or an error naming why not. */
  acp(id: string): AcpSession {
    const session = this.need(id);
    if (!(session instanceof AcpSession)) throw new Error("Not a structured session");
    return session;
  }

  agents(): Promise<AgentInfo[]> {
    return listAgents();
  }

  list(): SessionMeta[] {
    return [...this.sessions.values()].map((s) => s.meta());
  }

  killAll(): void {
    for (const s of this.sessions.values()) s.kill("SIGTERM");
  }

  presetNames(): string[] {
    return Object.keys(PRESETS);
  }
}
