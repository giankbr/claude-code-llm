import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { AgentSession } from "./session.ts";
import type { SessionMeta, SpawnOptions } from "../protocol.ts";
import { COUNTER_PATH, STATE_DIR } from "../paths.ts";

/** Built-in agent presets. `command` is resolved from PATH at spawn time. */
const PRESETS: Record<string, { command: string; args: string[] }> = {
  claude: { command: "claude", args: [] },
  codex: { command: "codex", args: [] },
  opencode: { command: "opencode", args: [] },
  bash: { command: process.env.SHELL || "bash", args: [] },
};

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
    return { agent: name, command: preset.command, args: [...preset.args, ...(options.args || [])] };
  }

  spawn(options: SpawnOptions): AgentSession {
    const { agent, command, args } = this.resolve(options);
    const session = new AgentSession({
      id: this.nextId(),
      agent,
      command,
      args,
      cwd: options.cwd || process.cwd(),
      name: options.name,
      cols: options.cols || 120,
      rows: options.rows || 32,
      env: { ...process.env, ...(options.env || {}), TERM: "xterm-256color" },
    });
    this.sessions.set(session.id, session);
    return session;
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
