import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { drainLines, encodeLine, type AgentInfo, type Incoming, type RequestBody, type SessionMeta, type ThreadItem, type ThreadResponse } from "../protocol.ts";
import { AcpSession } from "./acp-session.ts";

const FAKE = new URL("./testing/fake-agent.ts", import.meta.url).pathname;
const DAEMON = new URL("./daemon.ts", import.meta.url).pathname;
const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-acp-")));

type Item<K extends ThreadItem["kind"]> = Extract<ThreadItem, { kind: K }>;

async function waitFor<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const open: AcpSession[] = [];
function start(extra: Partial<ConstructorParameters<typeof AcpSession>[0]> = {}, env: Record<string, string> = {}): AcpSession {
  const s = new AcpSession({
    id: `t${open.length + 1}`,
    agent: "fake",
    command: "node",
    args: [FAKE],
    cwd: tmp,
    env: { ...process.env, ...env },
    ...extra,
  });
  open.push(s);
  return s;
}
const ready = (s: AcpSession) => waitFor("session ready", () => s.status === "running");
const idle = (s: AcpSession) => waitFor("turn end", () => !s.thread.activeTurn);
const exited = (s: AcpSession) => waitFor("exit", () => s.status === "exited");
const kinds = (s: AcpSession) => s.thread.items.map((i) => i.kind);

afterEach(async () => {
  for (const s of open.splice(0)) {
    s.kill("SIGKILL");
    await exited(s);
  }
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("AcpSession with a fake agent", () => {
  test("initialize → session/new → prompt → chunks, tool, permission → end_turn", async () => {
    const s = start();
    expect(s.meta()).toMatchObject({ status: "starting", transport: "acp", agentState: "idle", command: "node" });
    await ready(s);
    expect(s.meta().pid).toBeGreaterThan(0);
    expect(s.snapshot().state.configOptions.map((o) => [o.id, o.currentValue])).toEqual([["model", "fast"]]);

    const file = path.join(tmp, "edited.txt");
    s.prompt(`edit ${file}`);
    expect(() => s.prompt("again")).toThrow("A turn is already running");
    expect(s.meta()).toMatchObject({ activeTurn: true, agentState: "working" });

    const perm = await waitFor("permission", () => s.thread.pendingPermissions()[0]);
    expect(s.meta().agentState).toBe("blocked");
    expect(perm).toMatchObject({ title: "Edit file", toolId: "call-1" });
    expect(perm.options).toEqual([
      { optionId: "yes", name: "Allow", kind: "allow_once" },
      { optionId: "no", name: "Reject", kind: "reject_once" },
    ]);
    const seen = s.snapshot().rev;
    expect(() => s.permission(perm.id, "nope")).toThrow();
    s.permission(perm.id, "yes");
    expect(() => s.permission(perm.id, "yes")).toThrow("no longer waiting");

    await idle(s);
    expect(kinds(s)).toEqual(["message", "message", "message", "plan", "tool", "permission", "message"]);
    const [user, thought, said, plan, tool, permission, done] = s.thread.items as [
      Item<"message">, Item<"message">, Item<"message">, Item<"plan">, Item<"tool">, Item<"permission">, Item<"message">,
    ];
    expect(user).toMatchObject({ role: "user", text: `edit ${file}`, streaming: false });
    expect(thought).toMatchObject({ role: "thought", text: "Thinking hard.", streaming: false });
    expect(said).toMatchObject({ role: "agent", text: "I will edit it.", streaming: false });
    expect(plan.entries).toEqual([{ content: "Edit the file", priority: "high", status: "completed" }]);
    expect(tool).toMatchObject({ id: "call-1", title: "Edit file", toolKind: "edit", status: "completed", detail: file });
    expect(tool.content).toEqual([{ type: "diff", path: file, oldText: "one\n", newText: "one\ntwo\n" }]);
    expect(tool.diffStat).toEqual({ added: 1, removed: 0 });
    expect(permission.resolved).toBe("yes");
    expect(done).toMatchObject({ role: "agent", text: "Done.", streaming: false });
    // The agent wrote and read the file through the client's fs handlers.
    expect(readFileSync(file, "utf8")).toBe("one\ntwo\n");

    const later = s.snapshot(seen);
    expect(later.items.map((i) => i.kind).sort()).toEqual(["message", "permission", "plan", "tool"]);
    expect(later.state).toMatchObject({ activeTurn: false, usage: { used: 1200, size: 200000 } });
    expect(s.meta()).toMatchObject({ status: "running", agentState: "idle", activeTurn: false, title: "Edit a file" });

    // A second turn works on the same session.
    s.prompt("hello");
    await idle(s);
    expect(s.thread.items.at(-1)).toMatchObject({ kind: "message", role: "agent", text: "echo: hello" });
  });

  test("rejecting the permission fails the tool", async () => {
    const s = start();
    await ready(s);
    s.prompt(`edit ${path.join(tmp, "never.txt")}`);
    const perm = await waitFor("permission", () => s.thread.pendingPermissions()[0]);
    s.permission(perm.id, "no");
    await idle(s);
    expect(s.thread.get("call-1")).toMatchObject({ status: "failed" });
    expect(s.thread.get(perm.id)).toMatchObject({ resolved: "no" });
    expect(s.thread.items.at(-1)).toMatchObject({ kind: "message", text: "Not allowed." });
  });

  test("the first prompt is sent as soon as the session is ready", async () => {
    const s = start({ prompt: "hi there" });
    await waitFor("answer", () => s.thread.items.length >= 2 && !s.thread.activeTurn);
    expect(s.thread.items.map((i) => (i as Item<"message">).text)).toEqual(["hi there", "echo: hi there"]);
  });

  test("cancel stops the turn and cancels the unanswered permission", async () => {
    const s = start();
    await ready(s);
    s.prompt("hang");
    const perm = await waitFor("permission", () => s.thread.pendingPermissions()[0]);
    expect(s.thread.get(perm.toolId!)).toMatchObject({ kind: "tool", detail: "rm -rf x", toolKind: "execute" });
    s.cancel();
    expect(s.thread.get(perm.id)).toMatchObject({ resolved: "cancelled" });
    await idle(s);
    expect(s.thread.items.at(-1)).toMatchObject({ kind: "notice", level: "info", text: "Stopped." });
    expect(s.meta()).toMatchObject({ status: "running", agentState: "idle" });
    expect(() => s.permission(perm.id, "yes")).toThrow();
    s.cancel(); // no turn: nothing happens
    s.prompt("after");
    await idle(s);
    expect(s.thread.items.at(-1)).toMatchObject({ text: "echo: after" });
  });

  test("stop reasons and prompt errors become notices; the session stays usable", async () => {
    const s = start();
    await ready(s);
    s.prompt("refuse");
    await idle(s);
    expect(s.thread.items.at(-1)).toMatchObject({ kind: "notice", level: "error" });
    s.prompt("fail");
    await idle(s);
    const notice = s.thread.items.at(-1) as Item<"notice">;
    expect(notice).toMatchObject({ kind: "notice", level: "error" });
    expect(notice.text).toContain("model overloaded");
    expect(s.meta()).toMatchObject({ status: "running", error: undefined });
  });

  test("agent crash: session exits with an error and an error notice", async () => {
    const s = start();
    await ready(s);
    const codes: number[] = [];
    s.on("exit", (c: number) => codes.push(c));
    s.prompt("crash");
    await exited(s);
    const meta = s.meta();
    expect(meta).toMatchObject({ status: "exited", exitCode: 1, activeTurn: false, agentState: "idle" });
    expect(meta.error).toContain("stopped unexpectedly");
    expect(meta.error).toContain("exit code 3");
    expect(meta.error).toContain("boom");
    const notices = s.thread.items.filter((i) => i.kind === "notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ level: "error", text: meta.error });
    expect(s.snapshot().state.error).toBe(meta.error!);
    expect(s.thread.items.find((i) => i.kind === "message" && i.role === "agent")).toMatchObject({ streaming: false });
    expect(codes).toEqual([1]);
    expect(() => s.prompt("more")).toThrow(meta.error!);
  });

  test("a command that does not exist ends as an error, not an exception", async () => {
    const s = start({ command: "definitely-not-a-real-acp-agent", args: [] });
    await exited(s);
    expect(s.meta()).toMatchObject({ status: "exited", exitCode: 1 });
    expect(s.meta().error).toContain("was not found");
    expect(s.thread.items.at(-1)).toMatchObject({ kind: "notice", level: "error" });
  });

  test("a process that is not an ACP agent ends as an error", async () => {
    const s = start({ command: "node", args: ["-e", "console.error('nope'); process.exit(2)"] });
    await exited(s);
    expect(s.meta().exitCode).toBe(1);
    expect(s.meta().error).toContain("nope");
  });

  test("an agent that needs sign-in reports it", async () => {
    const s = start({}, { FAKE_ACP_AUTH: "1" });
    await exited(s);
    expect(s.meta().error).toContain("Not signed in to fake");
    expect(s.meta().error).toContain("fake login");
  });

  test("an agent that never answers times out while starting", async () => {
    const s = start({ command: "node", args: ["-e", "setInterval(() => {}, 1000)"], startTimeoutMs: 200 });
    await exited(s);
    expect(s.meta().error).toContain("did not answer while starting");
  });

  test("kill ends the session with exit code 0 and no error", async () => {
    const s = start();
    await ready(s);
    s.prompt("hang");
    await waitFor("permission", () => s.thread.pendingPermissions()[0]);
    s.kill();
    await exited(s);
    expect(s.meta()).toMatchObject({ status: "exited", exitCode: 0, error: undefined, activeTurn: false });
    expect(s.thread.pendingPermissions()).toHaveLength(0);
    expect(s.thread.items.filter((i) => i.kind === "notice")).toHaveLength(0);
  });

  test("setConfig changes a config option and the legacy mode", async () => {
    const s = start();
    await ready(s);
    await s.setConfig("model", "smart");
    expect(s.snapshot().state.configOptions[0]).toMatchObject({ id: "model", currentValue: "smart" });
    await expect(s.setConfig("model", "nope")).rejects.toThrow("not available");
    await expect(s.setConfig("other", "x")).rejects.toThrow("no setting");

    const legacy = start({}, { FAKE_ACP_LEGACY_MODES: "1" });
    await ready(legacy);
    expect(legacy.snapshot().state.configOptions).toMatchObject([{ id: "mode", category: "mode", currentValue: "ask" }]);
    await legacy.setConfig("mode", "code");
    expect(legacy.snapshot().state.configOptions[0]!.currentValue).toBe("code");
  });
});

describe("daemon with a fake agent", () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-d-")));
  const sockPath = path.join(dir, "daemon.sock");
  let daemon: ChildProcess | undefined;
  let sock: net.Socket | undefined;
  let buf = "";
  let n = 0;
  const waiters = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  function request<T>(body: RequestBody): Promise<T> {
    const id = `q${++n}`;
    return new Promise<T>((resolve, reject) => {
      waiters.set(id, { resolve: resolve as (v: unknown) => void, reject });
      sock!.write(encodeLine({ ...body, id }));
    });
  }

  afterAll(async () => {
    sock?.destroy();
    if (daemon && daemon.exitCode === null) {
      daemon.kill("SIGTERM");
      await new Promise((r) => daemon!.once("exit", r));
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("spawn, thread, prompt, permission, config, cancel, crash, kill over the socket", async () => {
    daemon = spawn("node", [DAEMON], {
      stdio: "ignore",
      env: {
        ...process.env,
        MAESTRO_DIR: dir,
        MAESTRO_ACP_AGENTS: JSON.stringify({ fake: { command: "node", args: [FAKE], name: "Fake" } }),
      },
    });
    sock = await waitFor("daemon socket", () =>
      new Promise<net.Socket | undefined>((resolve) => {
        const s = net.connect(sockPath);
        s.once("connect", () => resolve(s));
        s.once("error", () => resolve(undefined));
      })
    );
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      const { items, rest } = drainLines<Incoming>(buf + chunk);
      buf = rest;
      for (const msg of items) {
        if (!("id" in msg)) continue;
        const w = waiters.get(msg.id);
        waiters.delete(msg.id);
        if (msg.ok) w?.resolve(msg.data);
        else w?.reject(new Error(msg.error));
      }
    });

    const agents = await request<AgentInfo[]>({ type: "agents" });
    expect(agents.map((a) => a.id)).toEqual(["claude", "codex", "opencode", "gemini", "bash", "fake"]);
    expect(agents.find((a) => a.id === "fake")).toEqual({ id: "fake", name: "Fake", transport: "acp", available: true });
    expect(agents.find((a) => a.id === "bash")).toMatchObject({ transport: "pty", available: true });

    const meta = await request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: dir, name: "demo" } });
    expect(meta).toMatchObject({ agent: "fake", transport: "acp", status: "starting", name: "demo", cwd: dir });
    const id = meta.id;
    const getMeta = async () => (await request<SessionMeta[]>({ type: "list" })).find((s) => s.id === id)!;
    const thread = (since?: number) => request<ThreadResponse>({ type: "thread", sessionId: id, since });
    await waitFor("running", async () => (await getMeta()).status === "running");

    // Sessions get the orchestrator env.
    await request({ type: "prompt", sessionId: id, text: "env" });
    await waitFor("env turn", async () => !(await thread()).state.activeTurn);
    expect((await thread()).items.at(-1)).toMatchObject({ kind: "message", text: `session=${id}` });

    const file = path.join(dir, "out.txt");
    await request({ type: "prompt", sessionId: id, text: `edit ${file}` });
    await expect(request({ type: "prompt", sessionId: id, text: "x" })).rejects.toThrow("A turn is already running");
    const perm = await waitFor("permission", async () =>
      (await thread()).items.find((i): i is Item<"permission"> => i.kind === "permission" && !i.resolved)
    );
    expect((await getMeta()).agentState).toBe("blocked");
    const rev = (await thread()).rev;
    await request({ type: "permission", sessionId: id, requestId: perm.id, optionId: "yes" });
    const done = await waitFor("turn end", async () => {
      const t = await thread(rev);
      return !t.state.activeTurn && t;
    });
    expect(done.rev).toBeGreaterThan(rev);
    expect(done.items.every((i) => i.rev > rev)).toBe(true);
    expect(done.items.find((i) => i.kind === "tool")).toMatchObject({ status: "completed", diffStat: { added: 1, removed: 0 } });
    expect(done.items.find((i) => i.kind === "permission")).toMatchObject({ resolved: "yes" });
    expect(readFileSync(file, "utf8")).toBe("one\ntwo\n");
    expect(await getMeta()).toMatchObject({ agentState: "idle", activeTurn: false, title: "Edit a file" });

    await request({ type: "setConfig", sessionId: id, configId: "model", value: "smart" });
    expect((await thread()).state.configOptions).toMatchObject([{ id: "model", currentValue: "smart" }]);

    await request({ type: "prompt", sessionId: id, text: "hang" });
    await waitFor("second permission", async () => (await getMeta()).agentState === "blocked");
    await request({ type: "cancel", sessionId: id });
    await waitFor("cancelled", async () => !(await thread()).state.activeTurn);
    expect((await thread()).items.at(-1)).toMatchObject({ kind: "notice", text: "Stopped." });

    // PTY sessions still work next to it, and the two kinds reject each other's requests.
    const shell = await request<SessionMeta>({ type: "spawn", options: { command: "cat", cwd: dir } });
    expect(shell).toMatchObject({ transport: "pty", status: "running" });
    await expect(request({ type: "thread", sessionId: shell.id })).rejects.toThrow("Not a structured session");
    await expect(request({ type: "prompt", sessionId: shell.id, text: "x" })).rejects.toThrow("Not a structured session");
    await expect(request({ type: "resize", sessionId: id, cols: 80, rows: 24 })).rejects.toThrow("Not a terminal session");
    await expect(request({ type: "thread", sessionId: "t999" })).rejects.toThrow("No session t999");
    expect(await request<string>({ type: "screen", sessionId: id })).toContain("> env");
    await request({ type: "send", sessionId: shell.id, data: "hello", enter: true });

    // A crashing agent and a missing binary do not take the daemon down.
    await request({ type: "prompt", sessionId: id, text: "crash" });
    const crashed = await waitFor("crash", async () => {
      const m = await getMeta();
      return m.status === "exited" && m;
    });
    expect(crashed).toMatchObject({ exitCode: 1, agentState: "idle" });
    expect(crashed.error).toContain("stopped unexpectedly");
    expect((await thread()).items.at(-1)).toMatchObject({ kind: "notice", level: "error" });

    const missing = await request<SessionMeta>({ type: "spawn", options: { transport: "acp", command: "no-such-acp-agent-bin", cwd: dir } });
    const gone = await waitFor("launch failure", async () => {
      const m = (await request<SessionMeta[]>({ type: "list" })).find((s) => s.id === missing.id)!;
      return m.status === "exited" && m;
    });
    expect(gone.error).toContain("was not found");
    await expect(request({ type: "spawn", options: { transport: "acp", agent: "nope" } })).rejects.toThrow('Unknown agent "nope"');

    // kill works for both kinds.
    const second = await request<SessionMeta>({ type: "spawn", options: { agent: "fake", transport: "acp", cwd: dir, prompt: "hi" } });
    await waitFor("first prompt answered", async () => {
      const t = await request<ThreadResponse>({ type: "thread", sessionId: second.id });
      return t.items.length === 2 && !t.state.activeTurn;
    });
    await request({ type: "kill", sessionId: second.id });
    await request({ type: "kill", sessionId: shell.id, signal: "SIGKILL" });
    await waitFor("both exited", async () => {
      const all = await request<SessionMeta[]>({ type: "list" });
      return all.every((s) => s.status === "exited") && all;
    });
    const all = await request<SessionMeta[]>({ type: "list" });
    const killed = all.find((s) => s.id === second.id)!;
    expect(killed.exitCode).toBe(0);
    expect(killed.error).toBeUndefined();
    expect((await request<{ pong: boolean }>({ type: "ping" })).pong).toBe(true);

    await request({ type: "shutdown" });
    await waitFor("daemon exit", () => daemon!.exitCode !== null);
    expect(daemon.exitCode).toBe(0);
  }, 30000);
});
