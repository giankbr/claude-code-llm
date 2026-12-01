import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { AgentSession } from "./session.ts";
import type { SessionMeta, SpawnOptions } from "../protocol.ts";
import { BIN_DIR, COUNTER_PATH, SOCKET_PATH, STATE_DIR } from "../paths.ts";

/** Frame a child's message the way it lands in the parent's input (hc-style). */
function frameReport(from: AgentSession, text: string): string {
  const label = from.name ? `${from.id} ${from.name}` : from.id;
  return `\n<maestro from="${label}">\n${text}\n</maestro>\n`;
}

/** Built-in agent presets. `command` is resolved from PATH at spawn time. */
const PRESETS: Record<string, { command: string; args: string[] }> = {
  claude: { command: "claude", args: [] },
  codex: { command: "codex", args: [] },
  opencode: { command: "opencode", args: [] },
  bash: { command: process.env.SHELL || "bash", args: [] },
};

const CLAUDE_SESSION_FLAGS = new Set(["--session-id", "--resume", "-r", "--continue", "-c"]);

export class SessionManager {
  private readonly sessions = new Map<string, AgentSession>();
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

  spawn(options: SpawnOptions): AgentSession {
    const { agent, command, args } = this.resolve(options);
    const id = this.nextId();
    const parentPath = process.env.PATH || "";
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
      env: {
        ...process.env,
        ...(options.env || {}),
        TERM: "xterm-256color",
        // Let the agent inside this session drive the orchestrator.
        MAESTRO_SESSION: id,
        MAESTRO_SOCKET: SOCKET_PATH,
        PATH: `${BIN_DIR}:${parentPath}`,
      },
    });
    this.sessions.set(session.id, session);

    // When a child exits, notify its parent (T3 "lineage" awareness).
    if (session.parentId) {
      session.on("exit", (code: number) => {
        const parent = this.sessions.get(session.parentId!);
        if (parent && parent.status === "running") {
          const label = session.name ? `${session.id} ${session.name}` : session.id;
          parent.write(`\n<maestro from="${label}" event="exit" code="${code}"/>\n`);
        }
      });
    }
    return session;
  }

  /** Deliver a child's report into its parent session's input. */
  report(fromSessionId: string, text: string): void {
    const from = this.sessions.get(fromSessionId);
    if (!from) throw new Error(`No session ${fromSessionId}`);
    if (!from.parentId) throw new Error(`Session ${fromSessionId} has no parent`);
    const parent = this.sessions.get(from.parentId);
    if (!parent) throw new Error(`Parent ${from.parentId} is gone`);
    parent.write(frameReport(from, text));
  }

  get(id: string): AgentSession | undefined {
    return this.sessions.get(id);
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
