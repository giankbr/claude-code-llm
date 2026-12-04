import { fileURLToPath } from "node:url";
import { socketPath } from "../paths.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionMeta, ThreadResponse } from "../protocol.ts";
import { which } from "./catalog.ts";
import { alive, notifications, sleep, TestDaemon, waitFor, type Item } from "./testing/harness.ts";

const running: TestDaemon[] = [];
const dirs: string[] = [];
function daemonOn(dir?: string): TestDaemon {
  if (!dir) {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "podyum-3-")));
    dirs.push(dir);
  }
  const d = new TestDaemon(dir);
  running.push(d);
  return d;
}

afterEach(async () => {
  for (const d of running.splice(0)) await d.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const notices = (t: ThreadResponse) => t.items.filter((i): i is Item<"notice"> => i.kind === "notice").map((n) => n.text);
const NODE = which("node")!;

describe("settings in the daemon", () => {
  test("defaults, a merge, a refusal, and the same settings after a restart", async () => {
    const first = daemonOn();
    await first.start();
    expect(await first.settings()).toEqual({ textSize: "normal", theme: "dark", notify: { needsYou: true, done: true }, mcpServers: [] });

    const saved = await first.setSettings({
      theme: "light",
      defaultAgent: "fake",
      notify: { done: false },
      mcpServers: [{ name: "files", command: "node", args: ["server.js"], env: { TOKEN: "plain text" } }],
      unknown: "ignored",
    });
    expect(saved).toEqual({
      defaultAgent: "fake",
      textSize: "normal",
      theme: "light",
      notify: { needsYou: true, done: false },
      mcpServers: [{ id: expect.any(String), name: "files", enabled: true, command: "node", args: ["server.js"], env: { TOKEN: "plain text" } }],
    });
    await expect(first.setSettings({ textSize: "enormous" })).rejects.toThrow('textSize must be "small", "normal" or "large".');
    await expect(first.setSettings({ mcpServers: [{ name: "", command: "x" }] })).rejects.toThrow("mcpServers[0].name must be 1 to 60 characters.");
    await expect(first.setSettings("nope")).rejects.toThrow("The settings must be a JSON object.");
    expect(await first.settings()).toEqual(saved);

    const file = path.join(first.dir, "settings.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
    expect(await first.shutdown()).toBe(0);

    const second = daemonOn(first.dir);
    await second.start();
    expect(await second.settings()).toEqual(saved);
  }, 30000);

  test("a broken settings file does not stop the daemon: defaults, and the next save replaces it", async () => {
    const d = daemonOn();
    writeFileSync(path.join(d.dir, "settings.json"), "{ this is not json");
    await d.start();
    expect(await d.settings()).toEqual({ textSize: "normal", theme: "dark", notify: { needsYou: true, done: true }, mcpServers: [] });
    await d.setSettings({ textSize: "large" });
    expect(JSON.parse(readFileSync(path.join(d.dir, "settings.json"), "utf8")).textSize).toBe("large");
  }, 30000);
});

describe("MCP servers reach the agent", () => {
  for (const how of ["resume", "load", "new"] as const) {
    test(`on a new session and on a wake (${how}); a missing command is skipped with a notice`, async () => {
      const env: Record<string, string> = how === "new" ? {} : { FAKE_ACP_RESTORE: how };
      const first = daemonOn();
      await first.start(env);
      await first.setSettings({
        mcpServers: [
          { name: "good", command: "node", args: ["one", "two words"], env: { KEY: "value", OTHER: "x y" } },
          { name: "off", command: "node", enabled: false },
          { name: "missing", command: "no-such-mcp-server-xyz" },
        ],
      });
      const { id } = await first.spawn("fake");
      const good = { name: "good", command: NODE, args: ["one", "two words"], env: [{ name: "KEY", value: "value" }, { name: "OTHER", value: "x y" }] };
      expect(JSON.parse((await first.ask(id, "mcp")).replace("mcp=", ""))).toEqual({ via: "new", servers: [good] });
      const skipped = 'The MCP server "missing" was skipped: no-such-mcp-server-xyz was not found.';
      expect(notices(await first.thread(id))).toEqual([skipped]);

      await first.setSettings({
        mcpServers: [
          { name: "good", command: "node", args: ["one", "two words"], env: { KEY: "value", OTHER: "x y" } },
          { name: "second", command: NODE },
        ],
      });
      expect(JSON.parse((await first.ask(id, "mcp")).replace("mcp=", "")).servers).toEqual([good]);
      const other = await first.spawn("plain");
      const second = { name: "second", command: NODE, args: [], env: [] };
      expect(JSON.parse((await first.ask(other.id, "mcp")).replace("mcp=", ""))).toEqual({ via: "new", servers: [good, second] });
      expect(notices(await first.thread(other.id))).toEqual([]);
      expect(await first.shutdown()).toBe(0);

      const again = daemonOn(first.dir);
      await again.start(env);
      expect(await again.meta(id)).toMatchObject({ status: "exited", resumable: true });
      expect(JSON.parse((await again.ask(id, "mcp")).replace("mcp=", ""))).toEqual({ via: how, servers: [good, second] });
    }, 40000);
  }
});

describe("browser for agents", () => {
  test("a thread gets the browser once a message is about a website, and keeps it", async () => {
    const d = daemonOn();
    await d.start({ FAKE_ACP_RESTORE: "resume" });
    const { id } = await d.spawn("fake");
    const names = async () => (JSON.parse((await d.ask(id, "mcp")).replace("mcp=", "")).servers as { name: string }[]).map((s) => s.name);
    expect(await names()).toEqual([]);
    await d.ask(id, "tolong amati tiru website https://example.com");
    expect(notices(await d.thread(id))).toContain("Gave the agent a browser for this thread. It starts again with it, in the same conversation.");
    expect(await names()).toEqual(["browser"]);
    expect(await d.meta(id)).toMatchObject({ browserOn: true });
    await d.setSettings({ browser: "off" });
    const { id: other } = await d.spawn("fake");
    await d.ask(other, "clone https://example.com");
    expect(JSON.parse((await d.ask(other, "mcp")).replace("mcp=", "")).servers).toEqual([]);
  }, 40000);
});

describe("side panel browser", () => {
  test("a thread that is allowed gets the panel tools, and they reach the desktop driver", async () => {
    const d = daemonOn();
    await d.start({ FAKE_ACP_RESTORE: "resume" });
    const { id } = await d.spawn("fake");
    await expect(d.request({ type: "panelCall", sessionId: id, op: "read" })).rejects.toThrow("may not use the side panel browser");
    await d.ask(id, "hello");
    await d.request({ type: "threadPanel", sessionId: id, on: true });
    expect(await d.meta(id)).toMatchObject({ panelOn: true });
    const names = (JSON.parse((await d.ask(id, "mcp")).replace("mcp=", "")).servers as { name: string }[]).map((s) => s.name);
    expect(names).toContain("panel");
    await expect(d.request({ type: "panelCall", sessionId: id, op: "read" })).rejects.toThrow("desktop app is not open");

    const { spawn } = await import("node:child_process");
    const mcp = spawn("node", [fileURLToPath(new URL("../panelmcp.ts", import.meta.url))], { env: { ...process.env, PODYUM_SOCKET: socketPath(d.dir), PODYUM_SESSION: id } });
    let out = "";
    mcp.stdout.setEncoding("utf8").on("data", (c: string) => { out += c; });
    const rpc = async (n: number, method: string, params: unknown) => {
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
      const line = await waitFor(`rpc ${n}`, () => out.split("\n").find((l) => l.includes(`"id":${n}`)));
      return JSON.parse(line).result;
    };
    expect((await rpc(1, "initialize", { protocolVersion: "2025-06-18" })).serverInfo.name).toBe("podyum-panel");
    expect((await rpc(2, "tools/list", {})).tools.map((t: { name: string }) => t.name)).toEqual(["open", "read", "click", "type", "press", "scroll", "back", "screenshot"]);
    const polled = d.request<{ callId: string; op: string; args: { url: string } } | null>({ type: "panelNext", wait: 5000 });
    const answer = rpc(3, "tools/call", { name: "open", arguments: { url: "https://example.com" } });
    const call = await polled;
    expect(call).toMatchObject({ op: "open", args: { url: "https://example.com" } });
    await d.request({ type: "panelResult", callId: call!.callId, ok: true, data: "Page: Example Domain" });
    expect((await answer).content[0].text).toBe("Page: Example Domain");
    mcp.kill();
  }, 40000);
});

describe("queue", () => {
  test("tasks run one after another and end as done or failed", async () => {
    const d = daemonOn();
    await d.start({ PODYUM_QUEUE_TICK_MS: "100" });
    type Q = { running: boolean; tasks: { text: string; status: string; threadId?: string; error?: string }[] };
    await d.request({ type: "queueAdd", task: { text: "first", agent: "fake", cwd: d.dir } });
    await d.request({ type: "queueAdd", task: { text: "fail", agent: "fake", cwd: d.dir } });
    await d.request({ type: "queueAdd", task: { text: "third", agent: "fake", cwd: d.dir } });
    const before = await d.request<Q>({ type: "queue" });
    expect(before.tasks.map((t) => t.status)).toEqual(["waiting", "waiting", "waiting"]);
    await d.request({ type: "queueRun", on: true });
    const seen = new Set<number>();
    const end = await waitFor("queue done", async () => {
      const q = await d.request<Q>({ type: "queue" });
      seen.add(q.tasks.filter((t) => t.status === "running").length);
      return !q.running && q.tasks.every((t) => t.status !== "waiting" && t.status !== "running") && q;
    }, 30000);
    expect([...seen].every((n) => n <= 1)).toBe(true);
    expect(end.tasks.map((t) => t.status)).toEqual(["done", "failed", "done"]);
    expect(end.tasks[1]!.error).toContain("overloaded");
    expect(new Set(end.tasks.map((t) => t.threadId)).size).toBe(3);
    expect((await d.request<Q>({ type: "queueClear" })).tasks).toEqual([]);
  }, 40000);
});

describe("fallback agent", () => {
  test("a thread that hits a limit moves to the fallback agent and asks again", async () => {
    const d = daemonOn();
    await d.start();
    const { id } = await d.spawn("fake", { name: "Busy" });
    await d.prompt(id, "fail");
    await waitFor("failed", async () => !(await d.thread(id)).state.activeTurn);
    expect((await d.list()).filter((m) => m.parentId === id || m.task?.of === id)).toEqual([]);
    await d.setSettings({ fallback: "plain" });
    await d.prompt(id, "limit");
    const next = await waitFor("handoff", async () => (await d.list()).find((m) => m.task?.of === id && m.task.kind === "handoff"));
    expect(next.agent).toBe("plain");
    await waitFor("asked again", async () => (await d.thread(next.id)).items.some((i) => i.kind === "message" && i.role === "user" && i.text.includes("limit")));
    expect(notices(await d.thread(next.id)).some((n) => n.includes("hit a limit"))).toBe(true);
  }, 40000);
});

describe("notifications", () => {
  const by = (dir: string, title: string) => notifications(dir).filter((n) => n.title === title).map((n) => n.text);

  test("a waiting permission and a long turn notify; a visible page, a short turn, a stop and the settings do not", async () => {
    const d = daemonOn();
    await d.start();
    const blocked = async (id: string) => waitFor("blocked", async () => (await d.meta(id))?.agentState === "blocked");

    const a = await d.spawn("fake", { name: "Thread A" });
    await d.prompt(a.id, "hang");
    await blocked(a.id);
    await waitFor("needs-you notification", () => by(d.dir, "Thread A").length === 1);
    expect(by(d.dir, "Thread A")).toEqual(["Needs you: Run rm"]);
    await sleep(300);
    await d.request({ type: "cancel", sessionId: a.id });
    await waitFor("stopped", async () => !(await d.thread(a.id)).state.activeTurn);

    const b = await d.spawn("fake", { name: "Thread B" });
    await d.request({ type: "presence", visible: true, sessionId: b.id, page: "p1" });
    await d.prompt(b.id, "hang");
    await blocked(b.id);
    await d.request({ type: "cancel", sessionId: b.id });
    await waitFor("stopped", async () => !(await d.thread(b.id)).state.activeTurn);
    expect(await d.ask(b.id, "slow")).toBe("slow done");

    const c = await d.spawn("fake", { name: 'Thread "C" \\ & \'co\'\n$(id)' });
    expect(await d.ask(c.id, "quick")).toBe("echo: quick");
    expect(await d.ask(c.id, "slow")).toBe("slow done");
    const titleC = `Thread "C" \\ & 'co' $(id)`;
    await waitFor("finished notification", () => by(d.dir, titleC).length === 1);
    expect(by(d.dir, titleC)).toEqual(["Finished"]);
    expect(await d.ask(c.id, "slow")).toBe("slow done");

    const e = await d.spawn("fake", { name: "Thread E" });
    await d.request({ type: "presence", visible: false, sessionId: e.id, page: "p2" });
    expect(await d.ask(e.id, "slow")).toBe("slow done");
    await waitFor("finished notification", () => by(d.dir, "Thread E").length === 1);

    const q = await d.spawn("fake", { name: "Thread Q" });
    await d.prompt(q.id, "slow");
    expect(await d.prompt(q.id, "slow")).toEqual({ queued: true });
    await waitFor("both turns", async () => {
      const t = await d.thread(q.id);
      return !t.state.activeTurn && t.items.filter((i) => i.kind === "message" && i.role === "agent").length === 2;
    });
    await waitFor("finished notification", () => by(d.dir, "Thread Q").length === 1);

    await d.setSettings({ notify: { needsYou: false, done: false } });
    const f = await d.spawn("fake", { name: "Thread F" });
    expect(await d.ask(f.id, "slow")).toBe("slow done");
    await d.prompt(f.id, "hang");
    await blocked(f.id);
    await d.request({ type: "cancel", sessionId: f.id });
    await d.setSettings({ notify: { done: true } });
    const g = await d.spawn("fake", { name: "Thread G" });
    await d.prompt(g.id, "hang");
    await blocked(g.id);
    await d.request({ type: "cancel", sessionId: g.id });
    await waitFor("stopped", async () => !(await d.thread(g.id)).state.activeTurn);
    expect(await d.ask(g.id, "slow")).toBe("slow done");
    await waitFor("finished notification", () => by(d.dir, "Thread G").length === 1);

    await sleep(300);
    expect(notifications(d.dir)).toEqual([
      { title: "Thread A", text: "Needs you: Run rm" },
      { title: titleC, text: "Finished" },
      { title: "Thread E", text: "Finished" },
      { title: "Thread Q", text: "Finished" },
      { title: "Thread G", text: "Finished" },
    ]);
  }, 60000);
});

describe("terminal for a thread", () => {
  test.skipIf(process.platform === "win32")("created once, reused, silent when it ends, replaced, and ended with its thread", async () => {
    const d = daemonOn();
    await d.start();
    const work = path.join(d.dir, "work");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(work);
    const thread = await d.spawn("fake", { cwd: work });
    const id = thread.id;
    expect(await d.ask(id, "hello")).toBe("echo: hello");
    const before = await d.thread(id);

    const term = await d.request<SessionMeta>({ type: "terminal", sessionId: id });
    expect(term).toMatchObject({ transport: "pty", attachedTo: id, cwd: work, status: "running", agent: "bash", command: "/bin/sh" });
    expect(term.parentId).toBeUndefined();
    expect(term.id).not.toBe(id);
    expect((await d.request<SessionMeta>({ type: "terminal", sessionId: id })).id).toBe(term.id);
    expect((await d.list()).filter((s) => s.attachedTo === id).map((s) => s.id)).toEqual([term.id]);
    expect((await d.meta(id))!.attachedTo).toBeUndefined();

    await d.request({ type: "send", sessionId: term.id, data: "echo here-$(basename \"$PWD\")-$((40+2))", enter: true });
    await waitFor("shell output", async () => (await d.request<string>({ type: "screen", sessionId: term.id })).includes("here-work-42"));

    await expect(d.request({ type: "terminal", sessionId: term.id })).rejects.toThrow("That is a terminal, not a thread");
    await expect(d.request({ type: "terminal", sessionId: "t999" })).rejects.toThrow("No session t999");
    await expect(d.request({ type: "spawn", options: { agent: "fake", transport: "acp", attachedTo: id } })).rejects.toThrow("Only a terminal can be attached to a thread");
    await expect(d.request({ type: "spawn", options: { agent: "bash", attachedTo: "t999" } })).rejects.toThrow("No session t999");

    await d.request({ type: "send", sessionId: term.id, data: "exit 3", enter: true });
    await waitFor("terminal exit", async () => (await d.meta(term.id))?.status === "exited");
    await sleep(300);
    const after = await d.thread(id);
    expect(after.items).toEqual(before.items);
    expect(after.state.activeTurn).toBe(false);
    expect(after.state.queued).toEqual([]);

    const next = await d.request<SessionMeta>({ type: "terminal", sessionId: id });
    expect(next.id).not.toBe(term.id);
    expect(next).toMatchObject({ attachedTo: id, status: "running" });
    expect((await d.list()).filter((s) => s.attachedTo === id).map((s) => s.id)).toEqual([next.id]);

    const withParent = await d.request<SessionMeta>({ type: "spawn", options: { command: "/bin/sh", attachedTo: id, parentId: id, cwd: "/" } });
    expect(withParent).toMatchObject({ attachedTo: id, cwd: work });
    expect(withParent.parentId).toBeUndefined();
    await d.request({ type: "kill", sessionId: withParent.id, signal: "SIGKILL" });
    await waitFor("terminal exit", async () => (await d.meta(withParent.id))?.status === "exited");
    await sleep(300);
    expect((await d.thread(id)).items).toEqual(before.items);

    await d.request({ type: "kill", sessionId: id });
    await waitFor("agent exit", async () => (await d.meta(id))?.status === "exited");
    expect((await d.meta(next.id))?.status).toBe("running");
    expect(alive(next.pid!)).toBe(true);
    await d.request({ type: "remove", sessionId: id });
    expect((await d.list()).map((s) => s.id)).toEqual([]);
    await waitFor("shell gone", () => !alive(next.pid!));
  }, 40000);

  test.skipIf(process.platform === "win32")("a terminal of a plain PTY session works the same, and a child's exit still reaches its parent", async () => {
    const d = daemonOn();
    await d.start();
    const parent = await d.spawn("fake");
    const child = await d.request<SessionMeta>({ type: "spawn", options: { command: "/bin/sh", parentId: parent.id, cwd: d.dir, name: "kid" } });
    const term = await d.request<SessionMeta>({ type: "terminal", sessionId: child.id });
    expect(term).toMatchObject({ attachedTo: child.id, transport: "pty" });
    await d.request({ type: "kill", sessionId: term.id, signal: "SIGKILL" });
    await waitFor("terminal exit", async () => (await d.meta(term.id))?.status === "exited");
    await sleep(200);
    expect((await d.thread(parent.id)).items.filter((i) => i.kind === "message")).toEqual([]);
    await d.request({ type: "kill", sessionId: child.id, signal: "SIGKILL" });
    const t = await waitFor("exit notice", async () => {
      const r = await d.thread(parent.id);
      return r.items.some((i) => i.kind === "message" && i.role === "user") && r;
    });
    expect((t.items.find((i) => i.kind === "message" && i.role === "user") as Item<"message">).text).toContain(`<podyum from="${child.id} kid" event="exit"`);
  }, 30000);
});
