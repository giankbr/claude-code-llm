import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionMeta, ThreadResponse } from "../protocol.ts";
import { which } from "./catalog.ts";
import { alive, notifications, sleep, TestDaemon, waitFor, type Item } from "./testing/harness.ts";

// Real daemon processes on a private state dir (see testing/harness.ts).
const running: TestDaemon[] = [];
const dirs: string[] = [];
function daemonOn(dir?: string): TestDaemon {
  if (!dir) {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-3-")));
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

      // A change applies to sessions started or woken after it, not to the running one.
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

describe("notifications", () => {
  const by = (dir: string, title: string) => notifications(dir).filter((n) => n.title === title).map((n) => n.text);

  test("a waiting permission and a long turn notify; a visible page, a short turn, a stop and the settings do not", async () => {
    const d = daemonOn();
    await d.start();
    const blocked = async (id: string) => waitFor("blocked", async () => (await d.meta(id))?.agentState === "blocked");

    // Nobody is looking: the permission notifies, with the tool's title.
    const a = await d.spawn("fake", { name: "Thread A" });
    await d.prompt(a.id, "hang");
    await blocked(a.id);
    await waitFor("needs-you notification", () => by(d.dir, "Thread A").length === 1);
    expect(by(d.dir, "Thread A")).toEqual(["Needs you: Run rm"]);
    // The stop that follows is the user's own doing, and within 5 seconds anyway: nothing more.
    await sleep(300);
    await d.request({ type: "cancel", sessionId: a.id });
    await waitFor("stopped", async () => !(await d.thread(a.id)).state.activeTurn);

    // A page shows thread B in front: nothing, for the permission and for the long turn.
    const b = await d.spawn("fake", { name: "Thread B" });
    await d.request({ type: "presence", visible: true, sessionId: b.id, page: "p1" });
    await d.prompt(b.id, "hang");
    await blocked(b.id);
    await d.request({ type: "cancel", sessionId: b.id });
    await waitFor("stopped", async () => !(await d.thread(b.id)).state.activeTurn);
    expect(await d.ask(b.id, "slow")).toBe("slow done");

    // The page shows B, so thread C is not being looked at: its long turn notifies, its short one does not.
    const c = await d.spawn("fake", { name: 'Thread "C" \\ & \'co\'\n$(id)' });
    expect(await d.ask(c.id, "quick")).toBe("echo: quick");
    expect(await d.ask(c.id, "slow")).toBe("slow done");
    const titleC = `Thread "C" \\ & 'co' $(id)`;
    await waitFor("finished notification", () => by(d.dir, titleC).length === 1);
    expect(by(d.dir, titleC)).toEqual(["Finished"]);
    // Again within 5 seconds: the per-thread limit holds it back.
    expect(await d.ask(c.id, "slow")).toBe("slow done");

    // A hidden page is not looking, whatever thread it shows.
    const e = await d.spawn("fake", { name: "Thread E" });
    await d.request({ type: "presence", visible: false, sessionId: e.id, page: "p2" });
    expect(await d.ask(e.id, "slow")).toBe("slow done");
    await waitFor("finished notification", () => by(d.dir, "Thread E").length === 1);

    // A long turn followed at once by a queued message is not finished yet: one notification, at the end.
    const q = await d.spawn("fake", { name: "Thread Q" });
    await d.prompt(q.id, "slow");
    expect(await d.prompt(q.id, "slow")).toEqual({ queued: true });
    await waitFor("both turns", async () => {
      const t = await d.thread(q.id);
      return !t.state.activeTurn && t.items.filter((i) => i.kind === "message" && i.role === "agent").length === 2;
    });
    await waitFor("finished notification", () => by(d.dir, "Thread Q").length === 1);

    // Switched off in the settings.
    await d.setSettings({ notify: { needsYou: false, done: false } });
    const f = await d.spawn("fake", { name: "Thread F" });
    expect(await d.ask(f.id, "slow")).toBe("slow done");
    await d.prompt(f.id, "hang");
    await blocked(f.id);
    await d.request({ type: "cancel", sessionId: f.id });
    // Only "done" back on.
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
  test("created once, reused, silent when it ends, replaced, and ended with its thread", async () => {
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
    // The thread itself is not marked, and a plain terminal is not attached to anything.
    expect((await d.meta(id))!.attachedTo).toBeUndefined();

    // It is a shell in the thread's folder.
    await d.request({ type: "send", sessionId: term.id, data: "echo here-$(basename \"$PWD\")-$((40+2))", enter: true });
    await waitFor("shell output", async () => (await d.request<string>({ type: "screen", sessionId: term.id })).includes("here-work-42"));

    // A terminal is not a thread: it cannot have a terminal of its own or take thread requests.
    await expect(d.request({ type: "terminal", sessionId: term.id })).rejects.toThrow("That is a terminal, not a thread");
    await expect(d.request({ type: "terminal", sessionId: "t999" })).rejects.toThrow("No session t999");
    await expect(d.request({ type: "spawn", options: { agent: "fake", transport: "acp", attachedTo: id } })).rejects.toThrow("Only a terminal can be attached to a thread");
    await expect(d.request({ type: "spawn", options: { agent: "bash", attachedTo: "t999" } })).rejects.toThrow("No session t999");

    // It ends: the thread hears nothing of it (no exit notice, no new turn).
    await d.request({ type: "send", sessionId: term.id, data: "exit 3", enter: true });
    await waitFor("terminal exit", async () => (await d.meta(term.id))?.status === "exited");
    await sleep(300);
    const after = await d.thread(id);
    expect(after.items).toEqual(before.items);
    expect(after.state.activeTurn).toBe(false);
    expect(after.state.queued).toEqual([]);

    // The next request gets a new shell; the ended one is gone from the list.
    const next = await d.request<SessionMeta>({ type: "terminal", sessionId: id });
    expect(next.id).not.toBe(term.id);
    expect(next).toMatchObject({ attachedTo: id, status: "running" });
    expect((await d.list()).filter((s) => s.attachedTo === id).map((s) => s.id)).toEqual([next.id]);

    // A terminal spawned with a parent as well still tells no one when it ends.
    const withParent = await d.request<SessionMeta>({ type: "spawn", options: { command: "/bin/sh", attachedTo: id, parentId: id, cwd: "/" } });
    expect(withParent).toMatchObject({ attachedTo: id, cwd: work });
    expect(withParent.parentId).toBeUndefined();
    await d.request({ type: "kill", sessionId: withParent.id, signal: "SIGKILL" });
    await waitFor("terminal exit", async () => (await d.meta(withParent.id))?.status === "exited");
    await sleep(300);
    expect((await d.thread(id)).items).toEqual(before.items);

    // Ending the thread's agent leaves its terminal; removing the thread ends it.
    await d.request({ type: "kill", sessionId: id });
    await waitFor("agent exit", async () => (await d.meta(id))?.status === "exited");
    expect((await d.meta(next.id))?.status).toBe("running");
    expect(alive(next.pid!)).toBe(true);
    await d.request({ type: "remove", sessionId: id });
    expect((await d.list()).map((s) => s.id)).toEqual([]);
    await waitFor("shell gone", () => !alive(next.pid!));
  }, 40000);

  test("a terminal of a plain PTY session works the same, and a child's exit still reaches its parent", async () => {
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
    // The lineage notice of round one is untouched: the child's own exit is delivered.
    await d.request({ type: "kill", sessionId: child.id, signal: "SIGKILL" });
    const t = await waitFor("exit notice", async () => {
      const r = await d.thread(parent.id);
      return r.items.some((i) => i.kind === "message" && i.role === "user") && r;
    });
    expect((t.items.find((i) => i.kind === "message" && i.role === "user") as Item<"message">).text).toContain(`<maestro from="${child.id} kid" event="exit"`);
  }, 30000);
});
