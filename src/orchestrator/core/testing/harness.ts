/**
 * Test helpers: a real daemon process on a private state dir, driven over its
 * socket, with fake agents in the catalog. Nothing here touches ~/.maestro,
 * and a daemon started here never shows a real notification: what it would
 * show is appended to `<dir>/notify.log`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  drainLines,
  encodeLine,
  type Incoming,
  type PromptImage,
  type PromptResult,
  type RequestBody,
  type SessionMeta,
  type Settings,
  type ThreadItem,
  type ThreadResponse,
} from "../../protocol.ts";

export const FAKE = new URL("./fake-agent.ts", import.meta.url).pathname;
export const DAEMON = new URL("../daemon.ts", import.meta.url).pathname;

export type Item<K extends ThreadItem["kind"]> = Extract<ThreadItem, { kind: K }>;

export async function waitFor<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, ms = 10000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The catalog for tests: `fake` accepts images, `plain` does not. */
export const AGENTS = JSON.stringify({
  fake: { command: "node", args: [FAKE, "--images"], name: "Fake" },
  plain: { command: "node", args: [FAKE], name: "Plain" },
});

/** Environment of a daemon (or web server) under test. */
export function testEnv(dir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SHELL: "/bin/sh",
    MAESTRO_CLAUDE_PROFILES: "off",
        MAESTRO_ACP_AGENTS: AGENTS,
    MAESTRO_NOTIFY_LOG: path.join(dir, "notify.log"),
    MAESTRO_NOTIFY_MIN_TURN_MS: "200",
    ...extra,
    MAESTRO_DIR: dir,
  };
}

/** The notifications a daemon on `dir` would have shown. */
export function notifications(dir: string): { title: string; text: string }[] {
  const file = path.join(dir, "notify.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { title: string; text: string });
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class TestDaemon {
  readonly dir: string;
  private proc?: ChildProcess;
  private sock?: net.Socket;
  private buf = "";
  private n = 0;
  private readonly waiters = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(dir: string) {
    this.dir = dir;
  }

  /** `env` reaches the agent processes too. */
  async start(env: Record<string, string> = {}): Promise<void> {
    const proc = spawn("node", [DAEMON], { stdio: "ignore", env: testEnv(this.dir, env) });
    this.proc = proc;
    const sockPath = path.join(this.dir, "daemon.sock");
    const sock = await waitFor("daemon socket", () =>
      new Promise<net.Socket | undefined>((resolve) => {
        if (proc.exitCode !== null) throw new Error(`daemon exited with ${proc.exitCode}`);
        const s = net.connect(sockPath);
        s.once("connect", () => resolve(s));
        s.once("error", () => resolve(undefined));
      })
    );
    this.sock = sock;
    this.buf = "";
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    sock.on("data", (chunk: string) => {
      const { items, rest } = drainLines<Incoming>(this.buf + chunk);
      this.buf = rest;
      for (const msg of items) {
        if (!("id" in msg)) continue;
        const w = this.waiters.get(msg.id);
        this.waiters.delete(msg.id);
        if (msg.ok) w?.resolve(msg.data);
        else w?.reject(new Error(msg.error));
      }
    });
  }

  request<T = unknown>(body: RequestBody): Promise<T> {
    const id = `q${++this.n}`;
    return new Promise<T>((resolve, reject) => {
      this.waiters.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.sock!.write(encodeLine({ ...body, id }));
    });
  }

  list = () => this.request<SessionMeta[]>({ type: "list" });
  meta = async (id: string) => (await this.list()).find((s) => s.id === id);
  thread = (id: string, since?: number) => this.request<ThreadResponse>({ type: "thread", sessionId: id, since });
  prompt = (id: string, text: string, files?: string[], images?: PromptImage[]) =>
    this.request<PromptResult>({ type: "prompt", sessionId: id, text, files, images });
  settings = () => this.request<Settings>({ type: "getSettings" });
  setSettings = (settings: unknown) => this.request<Settings>({ type: "setSettings", settings });

  /** A structured session of the given agent, once its agent is ready. */
  async spawn(agent = "fake", options: { name?: string; cwd?: string } = {}): Promise<SessionMeta> {
    const meta = await this.request<SessionMeta>({ type: "spawn", options: { agent, transport: "acp", cwd: options.cwd ?? this.dir, name: options.name } });
    await waitFor(`${meta.id} running`, async () => (await this.meta(meta.id))?.status === "running");
    return meta;
  }

  /** Send a prompt and wait for the agent's answer to it. */
  async ask(id: string, text: string, files?: string[], images?: PromptImage[]): Promise<string> {
    await this.prompt(id, text, files, images);
    const t = await waitFor(`answer to "${text}"`, async () => {
      const r = await this.thread(id);
      const last = r.items.at(-1);
      const asked = r.items.findLast((i) => i.kind === "message" && i.role === "user");
      return !r.state.activeTurn && r.state.queued.length === 0 && last?.kind === "message" && last.role === "agent" && asked?.kind === "message" && asked.text === text && r;
    });
    return (t.items.at(-1) as Item<"message">).text;
  }

  /** Clean stop: the daemon flushes its threads and exits. Returns its exit code. */
  async shutdown(): Promise<number | null> {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return proc?.exitCode ?? null;
    this.request({ type: "shutdown" }).catch(() => {});
    await waitFor("daemon exit", () => (proc.exitCode !== null || proc.signalCode !== null ? true : undefined));
    this.sock?.destroy();
    return proc.exitCode;
  }

  /** Make sure nothing is left: a clean stop when possible, else the hard way. */
  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      await this.shutdown();
    } catch {
      proc.kill("SIGKILL");
      await waitFor("daemon killed", () => proc.exitCode !== null || proc.signalCode !== null);
    }
    this.sock?.destroy();
    rmSync(path.join(this.dir, "daemon.sock"), { force: true });
  }
}
