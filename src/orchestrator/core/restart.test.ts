import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  drainLines,
  encodeLine,
  type Incoming,
  type PromptResult,
  type RequestBody,
  type SearchMatch,
  type SessionMeta,
  type ThreadItem,
  type ThreadResponse,
} from "../protocol.ts";

// Real daemon processes on a private state dir (short path under os.tmpdir():
// a long one breaks the unix socket on macOS) with the fake agent in the catalog.
const FAKE = new URL("./testing/fake-agent.ts", import.meta.url).pathname;
const DAEMON = new URL("./daemon.ts", import.meta.url).pathname;

type Item<K extends ThreadItem["kind"]> = Extract<ThreadItem, { kind: K }>;

async function waitFor<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, ms = 10000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

class TestDaemon {
  readonly dir: string;
  private proc?: ChildProcess;
  private sock?: net.Socket;
  private buf = "";
  private n = 0;
  private readonly waiters = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(dir: string) {
    this.dir = dir;
  }

  /** `agent`: the launch command of the catalog's "fake" agent; `env` reaches the agent processes too. */
  async start(env: Record<string, string> = {}, agent: { command: string; args: string[] } = { command: "node", args: [FAKE] }): Promise<void> {
    const proc = spawn("node", [DAEMON], {
      stdio: "ignore",
      env: { ...process.env, ...env, MAESTRO_DIR: this.dir, MAESTRO_NOTIFY: "off", MAESTRO_CLAUDE_PROFILES: "off", MAESTRO_ACP_AGENTS: JSON.stringify({ fake: { ...agent, name: "Fake" } }) },
    });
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
  prompt = (id: string, text: string, files?: string[]) => this.request<PromptResult>({ type: "prompt", sessionId: id, text, files });

  /** Send a prompt and wait for the agent's answer to it. */
  async ask(id: string, text: string, files?: string[]): Promise<string> {
    await this.prompt(id, text, files);
    const t = await waitFor(`answer to "${text}"`, async () => {
      const r = await this.thread(id);
      const last = r.items.at(-1);
      const asked = r.items.findLast((i) => i.kind === "message" && i.role === "user");
      return !r.state.activeTurn && r.state.queued.length === 0 && last?.kind === "message" && last.role === "agent" && asked?.kind === "message" && asked.text === text && r;
    });
    return (t.items.at(-1) as Item<"message">).text;
  }

  /** Clean stop: the daemon flushes its threads and exits with 0. */
  async shutdown(): Promise<void> {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    this.request({ type: "shutdown" }).catch(() => {});
    await waitFor("daemon exit", () => (proc.exitCode !== null || proc.signalCode !== null ? true : undefined));
    this.sock?.destroy();
    // read again: the guard above narrowed it to null, and it has changed since
    expect(proc.exitCode as number | null).toBe(0);
  }

  /** The daemon dies on the spot, as in a crash or power loss. */
  async crash(): Promise<void> {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    proc.kill("SIGKILL");
    await waitFor("daemon killed", () => proc.exitCode !== null || proc.signalCode !== null);
    this.sock?.destroy();
    rmSync(path.join(this.dir, "daemon.sock"), { force: true });
  }
}

const running: TestDaemon[] = [];
const dirs: string[] = [];
function daemonOn(dir?: string): TestDaemon {
  if (!dir) {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-r-")));
    dirs.push(dir);
  }
  const d = new TestDaemon(dir);
  running.push(d);
  return d;
}

afterEach(async () => {
  for (const d of running.splice(0)) await d.crash();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const messages = (t: ThreadResponse) => t.items.filter((i): i is Item<"message"> => i.kind === "message").map((m) => `${m.role}:${m.text}`);
const notices = (t: ThreadResponse) => t.items.filter((i): i is Item<"notice"> => i.kind === "notice").map((n) => n.text);
const LOST = "fake could not restore its memory of this thread. It continues from here without the earlier messages.";

describe("threads survive a daemon restart", () => {
  for (const how of ["resume", "load", "none"] as const) {
    test(`restart, see the dormant thread, send a prompt, it wakes and answers (${how})`, async () => {
      const env: Record<string, string> = how === "none" ? {} : { FAKE_ACP_RESTORE: how };
      const first = daemonOn();
      await first.start(env);
      const spawned = await first.request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: first.dir } });
      const id = spawned.id;
      const acpId = (await first.ask(id, "whoami")).replace("acp=", "");
      await first.request({ type: "rename", sessionId: id, name: "Kept thread" });
      const shell = await first.request<SessionMeta>({ type: "spawn", options: { command: "cat", cwd: first.dir } });
      const before = await first.thread(id);
      await first.shutdown();

      expect(readdirSync(path.join(first.dir, "threads")).sort()).toEqual(["index.json", `${id}.json`]);
      expect(JSON.parse(readFileSync(path.join(first.dir, "threads", "index.json"), "utf8")).sessions).toMatchObject([{ id, agent: "fake", name: "Kept thread" }]);

      const second = daemonOn(first.dir);
      await second.start(env);
      // Dormant: listed, readable, no process. The terminal session is gone.
      const all = await second.list();
      expect(all.map((s) => s.id)).toEqual([id]);
      expect(all.some((s) => s.id === shell.id)).toBe(false);
      expect(all[0]).toMatchObject({
        id, agent: "fake", transport: "acp", status: "exited", resumable: true, name: "Kept thread",
        cwd: first.dir, createdAt: spawned.createdAt, activeTurn: false, agentState: "idle",
      });
      expect(all[0]!.pid).toBeUndefined();
      expect(all[0]!.error).toBeUndefined();
      const dormant = await second.thread(id);
      expect(messages(dormant)).toEqual(["user:whoami", `agent:acp=${acpId}`]);
      expect(dormant.items.map((i) => i.id)).toEqual(before.items.map((i) => i.id));
      expect(dormant.rev).toBeGreaterThan(before.rev);
      expect(dormant.state).toMatchObject({ activeTurn: false, queued: [] });
      expect(dormant.state.commands.map((c) => c.name)).toEqual(["review", "compact"]);
      expect((await second.thread(id, before.rev)).items).toEqual([]); // nothing changed since the page last looked
      // Dormant threads are searched too.
      expect(await second.request<SearchMatch[]>({ type: "search", query: "WHOAMI" })).toEqual([
        { id, itemId: dormant.items[0]!.id, role: "user", snippet: "whoami" },
      ]);
      // Things that need a running agent say so.
      await expect(second.request({ type: "setConfig", sessionId: id, configId: "model", value: "smart" })).rejects.toThrow("This session has ended");

      // A prompt wakes it.
      expect(await second.prompt(id, "whoami")).toEqual({ queued: true });
      const waking = await second.meta(id);
      expect(["starting", "running"]).toContain(waking!.status);
      const woke = await waitFor("woken answer", async () => {
        const t = await second.thread(id);
        return !t.state.activeTurn && t.state.queued.length === 0 && messages(t).length === 4 && t;
      });
      expect(await second.meta(id)).toMatchObject({ status: "running", resumable: false });
      expect((await second.meta(id))!.pid).toBeGreaterThan(0);
      expect(messages(woke).join("\n")).not.toContain("replayed");
      expect(woke.items.some((i) => i.id === "replayed-call")).toBe(false);
      const answer = messages(woke).at(-1)!;
      if (how === "none") {
        expect(answer).toMatch(/^agent:acp=fake-\d+$/);
        expect(answer).not.toBe(`agent:acp=${acpId}`);
        expect(notices(woke)).toEqual([LOST]);
      } else {
        expect(answer).toBe(`agent:acp=${acpId}`);
        expect(notices(woke)).toEqual([]);
      }
      // The thread was renamed before the restart: the user's name stays and the
      // title the agent sends while loading is not shown (CONTRACT.md, rename).
      if (how === "load") {
        const woken = await second.meta(id);
        expect(woken!.name).toBe("Kept thread");
        expect(woken!.title).toBeUndefined();
      }
      // The session works as before, and a new one gets a new id.
      expect(await second.ask(id, "again")).toBe("echo: again");
      const next = await second.request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: first.dir } });
      expect(Number(next.id.slice(1))).toBeGreaterThan(Number(shell.id.slice(1)));
      await second.shutdown();

      // A third start has everything the second one added.
      const third = daemonOn(first.dir);
      await third.start(env);
      expect((await third.list()).map((s) => s.id).sort()).toEqual([id, next.id].sort());
      expect(messages(await third.thread(id)).slice(-2)).toEqual(["user:again", "agent:echo: again"]);
      await third.shutdown();
    }, 40000);
  }

  test("a daemon that dies in the middle of a turn: the thread comes back settled, the queue is kept", async () => {
    const first = daemonOn();
    await first.start({ FAKE_ACP_RESTORE: "resume" });
    const { id } = await first.request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: first.dir } });
    await first.ask(id, "hello");
    await first.prompt(id, "hang");
    await waitFor("blocked", async () => (await first.meta(id))!.agentState === "blocked");
    expect(await first.prompt(id, "for later")).toEqual({ queued: true });
    const live = await first.thread(id);
    expect(live.state.activeTurn).toBe(true);
    // Nothing flushes during a turn; the debounced write has to get it to disk.
    const file = path.join(first.dir, "threads", `${id}.json`);
    await waitFor("debounced write", () => {
      const text = readFileSync(file, "utf8");
      return text.includes("for later") && text.includes("Run rm");
    });
    await first.crash();

    const second = daemonOn(first.dir);
    await second.start({ FAKE_ACP_RESTORE: "resume" });
    expect(await second.meta(id)).toMatchObject({ status: "exited", resumable: true, activeTurn: false, agentState: "idle" });
    const t = await second.thread(id);
    expect(t.state).toMatchObject({ activeTurn: false, queued: [{ text: "for later" }] });
    expect(t.items.map((i) => i.id)).toEqual(live.items.map((i) => i.id));
    expect(t.items.find((i) => i.kind === "tool")).toMatchObject({ status: "failed", title: "Run rm" });
    expect(t.items.find((i) => i.kind === "permission")).toMatchObject({ resolved: "cancelled" });
    expect(t.items.filter((i) => i.kind === "message").every((m) => m.kind === "message" && !m.streaming)).toBe(true);
    // A page that last saw the live thread gets the settled items with newer revs.
    const changed = await second.thread(id, live.rev);
    expect(changed.rev).toBeGreaterThan(live.rev);
    expect(changed.items.map((i) => i.kind).sort()).toEqual(["permission", "tool"]);
    expect(await second.request<string>({ type: "screen", sessionId: id })).toContain("> hello");

    // Waking without a new message sends what was waiting.
    await second.request({ type: "resume", sessionId: id });
    const woke = await waitFor("queued message answered", async () => {
      const r = await second.thread(id);
      return !r.state.activeTurn && messages(r).at(-1) === "agent:echo: for later" && r;
    });
    expect(woke.state.queued).toEqual([]);
    expect(await second.meta(id)).toMatchObject({ status: "running", resumable: false });
    await second.shutdown();
  }, 40000);

  test("corrupt and half-written files are skipped; ids already on disk are never handed out again", async () => {
    const first = daemonOn();
    await first.start();
    const a = await first.request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: first.dir } });
    await first.ask(a.id, "keep me");
    const b = await first.request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: first.dir } });
    await first.ask(b.id, "break me");
    await first.shutdown();

    const threads = path.join(first.dir, "threads");
    const good = readFileSync(path.join(threads, `${b.id}.json`), "utf8");
    writeFileSync(path.join(threads, `${b.id}.json`), good.slice(0, Math.floor(good.length / 2))); // cut off
    writeFileSync(path.join(threads, "t40.json"), "not json at all");
    writeFileSync(path.join(threads, "t41.json"), JSON.stringify({ version: 1, meta: { id: "t41", agent: "fake", command: "node", cwd: first.dir }, thread: { items: "nope" } }));
    writeFileSync(path.join(threads, "index.json"), "\0\0\0");
    writeFileSync(path.join(threads, `${a.id}.json.999.1.tmp`), "{\"version\":1,");
    rmSync(path.join(first.dir, "counter.json")); // the id counter is lost as well

    const second = daemonOn(first.dir);
    await second.start();
    expect((await second.list()).map((s) => s.id)).toEqual([a.id]);
    expect(messages(await second.thread(a.id))).toEqual(["user:keep me", "agent:echo: keep me"]);
    await expect(second.thread(b.id)).rejects.toThrow(`No session ${b.id}`);
    const fresh = await second.request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: first.dir } });
    expect(fresh.id).toBe("t42");
    const pty = await second.request<SessionMeta>({ type: "spawn", options: { command: "cat", cwd: first.dir } });
    expect(pty.id).toBe("t43");
    await second.ask(fresh.id, "hi");
    await second.shutdown();
    // The damaged files were left alone, the temp file is gone, the index is whole again.
    expect(readFileSync(path.join(threads, "t40.json"), "utf8")).toBe("not json at all");
    expect(existsSync(path.join(threads, `${a.id}.json.999.1.tmp`))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(threads, "index.json"), "utf8")).sessions.map((s: { id: string }) => s.id)).toEqual([a.id, "t42"]);
    expect(JSON.parse(readFileSync(path.join(first.dir, "counter.json"), "utf8")).counter).toBe(43);
  }, 40000);

  test("a wake-up that fails (agent missing, then not signed in) leaves the thread readable and resumable", async () => {
    const first = daemonOn();
    await first.start({ FAKE_ACP_RESTORE: "resume" });
    const { id } = await first.request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: first.dir } });
    await first.ask(id, "before");
    await first.shutdown();

    // The agent is not installed any more.
    const second = daemonOn(first.dir);
    await second.start({ FAKE_ACP_RESTORE: "resume" }, { command: "no-such-acp-agent-bin", args: [] });
    expect(await second.prompt(id, "are you there")).toEqual({ queued: true });
    const failed = await waitFor("failed wake", async () => {
      const m = await second.meta(id);
      return m && m.status === "exited" && m.error ? m : undefined;
    });
    expect(failed).toMatchObject({ status: "exited", exitCode: 1, resumable: true });
    expect(failed!.error).toContain("was not found");
    let t = await second.thread(id);
    expect(messages(t)).toEqual(["user:before", "agent:echo: before"]);
    expect(t.items.at(-1)).toMatchObject({ kind: "notice", level: "error", text: failed!.error });
    expect(t.state).toMatchObject({ error: failed!.error, queued: [{ text: "are you there" }] });
    await second.shutdown();

    // It is there again but wants a sign-in.
    const third = daemonOn(first.dir);
    await third.start({ FAKE_ACP_RESTORE: "resume", FAKE_ACP_AUTH: "1" });
    expect(await third.meta(id)).toMatchObject({ status: "exited", resumable: true, error: failed!.error });
    await third.request({ type: "resume", sessionId: id });
    const signedOut = await waitFor("auth failure", async () => {
      const m = await third.meta(id);
      return m!.status === "exited" && m!.error?.includes("Not signed in") && m;
    });
    expect(signedOut!.resumable).toBe(true);
    t = await third.thread(id);
    expect(t.state.queued.map((q) => q.text)).toEqual(["are you there"]);
    expect(notices(t)).toHaveLength(2);
    await third.shutdown();

    // All good again: the message that waited through both failures is answered.
    const fourth = daemonOn(first.dir);
    await fourth.start({ FAKE_ACP_RESTORE: "resume" });
    await fourth.request({ type: "resume", sessionId: id });
    const ok = await waitFor("answer at last", async () => {
      const r = await fourth.thread(id);
      return !r.state.activeTurn && messages(r).at(-1) === "agent:echo: are you there" && r;
    });
    expect(ok.state.error).toBeUndefined();
    expect(await fourth.meta(id)).toMatchObject({ status: "running", resumable: false });
    expect((await fourth.meta(id))!.error).toBeUndefined();
    await fourth.shutdown();
  }, 40000);

  test("rename, remove, unqueue and prompt files over the socket; a removed session does not come back", async () => {
    const d = daemonOn();
    await d.start();
    writeFileSync(path.join(d.dir, "note.txt"), "hi\n");
    const one = await d.request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: d.dir } });
    const two = await d.request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: d.dir, name: "two" } });
    const shell = await d.request<SessionMeta>({ type: "spawn", options: { command: "cat", cwd: d.dir } });
    await waitFor("running", async () => (await d.meta(one.id))!.status === "running");

    // rename
    await d.request({ type: "rename", sessionId: one.id, name: "  Renamed  " });
    await d.request({ type: "rename", sessionId: shell.id, name: "shell" });
    expect((await d.meta(one.id))!.name).toBe("Renamed");
    expect((await d.meta(shell.id))!.name).toBe("shell");
    await expect(d.request({ type: "rename", sessionId: one.id, name: "   " })).rejects.toThrow("The name must be 1 to 120 characters");
    await expect(d.request({ type: "rename", sessionId: one.id, name: "x".repeat(121) })).rejects.toThrow("The name must be 1 to 120 characters");
    await expect(d.request({ type: "rename", sessionId: "t999", name: "x" })).rejects.toThrow("No session t999");

    // files in a prompt
    expect(await d.ask(one.id, "links @note.txt", ["note.txt"])).toBe(`links=[{"name":"note.txt","uri":"file://${d.dir}/note.txt"}]`);
    await expect(d.prompt(one.id, "links", ["../outside.txt"])).rejects.toThrow("The path is outside the working folder: ../outside.txt");
    await expect(d.prompt(one.id, "links", ["missing.txt"])).rejects.toThrow("File not found: missing.txt");
    await expect(d.prompt(one.id, "links", Array.from({ length: 21 }, () => "note.txt"))).rejects.toThrow("At most 20 files");
    expect(messages(await d.thread(one.id))).toHaveLength(2); // refused prompts left nothing behind

    // queue over the socket
    expect(await d.prompt(one.id, "slow")).toEqual({ queued: false });
    expect(await d.prompt(one.id, "a")).toEqual({ queued: true });
    expect(await d.prompt(one.id, "b")).toEqual({ queued: true });
    const queued = (await d.thread(one.id)).state.queued;
    expect(queued.map((q) => q.text)).toEqual(["a", "b"]);
    await d.request({ type: "unqueue", sessionId: one.id, queueId: queued[0]!.id });
    await expect(d.request({ type: "unqueue", sessionId: one.id, queueId: queued[0]!.id })).rejects.toThrow("no longer in the queue");
    await expect(d.request({ type: "unqueue", sessionId: shell.id, queueId: "q1" })).rejects.toThrow("Not a structured session");
    await waitFor("b answered", async () => messages(await d.thread(one.id)).at(-1) === "agent:echo: b");
    expect(messages(await d.thread(one.id)).slice(-4)).toEqual(["user:slow", "agent:slow done", "user:b", "agent:echo: b"]);

    // remove: a running structured session, a terminal session
    const file = path.join(d.dir, "threads", `${one.id}.json`);
    expect(existsSync(file)).toBe(true);
    const pid = (await d.meta(one.id))!.pid!;
    await d.prompt(one.id, "hang"); // a write is pending when it is removed
    await d.request({ type: "remove", sessionId: one.id });
    await d.request({ type: "remove", sessionId: shell.id });
    await expect(d.request({ type: "remove", sessionId: one.id })).rejects.toThrow(`No session ${one.id}`);
    await expect(d.thread(one.id)).rejects.toThrow(`No session ${one.id}`);
    expect((await d.list()).map((s) => s.id)).toEqual([two.id]);
    expect(existsSync(file)).toBe(false);
    await waitFor("agent process ended", () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    await new Promise((r) => setTimeout(r, 700)); // longer than the debounce: no late write
    expect(existsSync(file)).toBe(false);
    await d.shutdown();

    const again = daemonOn(d.dir);
    await again.start();
    expect((await again.list()).map((s) => [s.id, s.name])).toEqual([[two.id, "two"]]);
    // remove works on a dormant session too
    await again.request({ type: "remove", sessionId: two.id });
    expect(await again.list()).toEqual([]);
    expect(readdirSync(path.join(d.dir, "threads"))).toEqual(["index.json"]);
    await again.shutdown();
  }, 40000);
});
