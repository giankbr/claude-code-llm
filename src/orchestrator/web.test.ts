import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { encodeLine, type AgentInfo, type SessionMeta, type ThreadResponse } from "./protocol.ts";

// The web server and its daemon run as real processes with a private state dir
// and a fake ACP agent in the catalog, so nothing touches ~/.maestro.
const WEB = new URL("./web.ts", import.meta.url).pathname;
const FAKE = new URL("./core/testing/fake-agent.ts", import.meta.url).pathname;
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-w-")));
const repo = path.join(dir, "repo");
let web: ChildProcess;
let base = "";

type Reply<T> = { status: number; data: T };

/** Plain HTTP so the test controls the Host and Origin headers. */
function call<T = any>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply<T>> {
  return new Promise((resolve, reject) => {
    const req = http.request(base + url, { method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode || 0, data: JSON.parse(text) as T }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}
const get = <T = any>(url: string) => call<T>("GET", url);
const post = <T = any>(url: string, body: unknown) => call<T>("POST", url, body);

async function waitFor<T>(what: string, check: () => Promise<T | undefined | false>, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  writeFileSync(path.join(repo, "a.txt"), "a\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "init");

  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  base = `http://127.0.0.1:${port}`;
  web = spawn("node", ["-e", `import(${JSON.stringify(WEB)}).then((m) => m.runWeb(${port}))`], {
    stdio: "ignore",
    env: {
      ...process.env,
      MAESTRO_DIR: dir,
      MAESTRO_ACP_AGENTS: JSON.stringify({ fake: { command: "node", args: [FAKE], name: "Fake" } }),
    },
  });
  await waitFor("web server", () => get("/api/list").then((r) => r.status === 200, () => false), 15000);
}, 20000);

afterAll(async () => {
  // Stop the daemon the web server started, then the server itself.
  await new Promise<void>((resolve) => {
    const s = net.connect(path.join(dir, "daemon.sock"));
    s.once("connect", () => s.write(encodeLine({ id: "x", type: "shutdown" })));
    s.once("close", () => resolve());
    s.once("error", () => resolve());
  });
  web?.kill("SIGKILL");
  try {
    const pid = Number(readFileSync(path.join(dir, "daemon.pid"), "utf8"));
    if (pid) process.kill(pid, "SIGKILL");
  } catch {
    // pid file is removed on a clean shutdown
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("web API", () => {
  test("only local pages may call it", async () => {
    expect((await call("GET", "/api/list", undefined, { origin: "https://example.com" })).status).toBe(403);
    expect((await call("POST", "/api/spawn", { agent: "bash" }, { origin: "https://example.com" })).status).toBe(403);
    expect((await call("GET", "/api/list", undefined, { host: "evil.example:80" })).status).toBe(403);
    // another app on this machine is not this server's own page
    expect((await call("GET", "/api/list", undefined, { origin: "http://localhost:5173" })).status).toBe(403);
    expect((await call("GET", "/api/list", undefined, { origin: base })).status).toBe(200);
    expect((await call("GET", "/api/list")).status).toBe(200);
  });

  test("agents, spawn with the catalog's transport, thread, prompt, permission, config, cancel, kill", async () => {
    const agents = await get<AgentInfo[]>("/api/agents");
    expect(agents.status).toBe(200);
    expect(agents.data.find((a) => a.id === "fake")).toEqual({ id: "fake", name: "Fake", transport: "acp", available: true });

    const spawned = await post<SessionMeta>("/api/spawn", { agent: "fake", cwd: repo, name: "demo" });
    expect(spawned.status).toBe(200);
    expect(spawned.data).toMatchObject({ agent: "fake", transport: "acp", cwd: repo, name: "demo" });
    const id = spawned.data.id;
    const thread = async (since = 0) => (await get<ThreadResponse>(`/api/thread?id=${id}&since=${since}`)).data;
    await waitFor("running", async () => (await get<SessionMeta[]>("/api/list")).data.find((s) => s.id === id)?.status === "running");

    const file = path.join(dir, "web-out.txt");
    expect(await post("/api/prompt", { id, text: `edit ${file}` })).toEqual({ status: 200, data: { ok: true } });
    const busy = await post("/api/prompt", { id, text: "again" });
    expect(busy).toEqual({ status: 409, data: { error: "A turn is already running" } });
    const perm = await waitFor("permission", async () => (await thread()).items.find((i) => i.kind === "permission"));
    const rev = (await thread()).rev;
    expect((await post("/api/permission", { id, requestId: perm.id, optionId: "bad" })).status).toBe(400);
    expect((await post("/api/permission", { id, requestId: perm.id, optionId: "yes" })).data).toEqual({ ok: true });
    const after = await waitFor("turn end", async () => {
      const t = await thread(rev);
      return !t.state.activeTurn && t;
    });
    expect(after.items.every((i) => i.rev > rev)).toBe(true);
    expect(after.items.find((i) => i.kind === "tool")).toMatchObject({ status: "completed" });
    expect(readFileSync(file, "utf8")).toBe("one\ntwo\n");

    expect((await post("/api/config", { id, configId: "model", value: "smart" })).data).toEqual({ ok: true });
    expect((await thread()).state.configOptions).toMatchObject([{ id: "model", currentValue: "smart" }]);
    expect((await post("/api/config", { id, configId: "model", value: "nope" })).status).toBe(400);

    await post("/api/prompt", { id, text: "hang" });
    await waitFor("blocked", async () => (await get<SessionMeta[]>("/api/list")).data.find((s) => s.id === id)?.agentState === "blocked");
    expect((await post("/api/cancel", { id })).data).toEqual({ ok: true });
    await waitFor("stopped", async () => !(await thread()).state.activeTurn);
    expect((await thread()).items.at(-1)).toMatchObject({ kind: "notice", text: "Stopped." });

    // Git routes are answered by gitapi for the session's folder.
    const status = await get(`/api/git/status?id=${id}`);
    expect(status.status).toBe(200);
    expect(status.data.isRepo).toBe(true);

    expect((await post("/api/kill", { id })).data).toEqual({ ok: true });
    const dead = await waitFor("exit", async () => {
      const m = (await get<SessionMeta[]>("/api/list")).data.find((s) => s.id === id)!;
      return m.status === "exited" && m;
    });
    expect(dead.exitCode).toBe(0);
  }, 20000);

  test("spawn: first prompt, ~ and missing folders, unknown agents, bad bodies", async () => {
    const withPrompt = await post<SessionMeta>("/api/spawn", { agent: "fake", cwd: dir, prompt: "hello" });
    expect(withPrompt.status).toBe(200);
    const id = withPrompt.data.id;
    const t = await waitFor("answer", async () => {
      const r = (await get<ThreadResponse>(`/api/thread?id=${id}`)).data;
      return r.items.length === 2 && !r.state.activeTurn && r;
    });
    expect(t.items.map((i) => (i as { text: string }).text)).toEqual(["hello", "echo: hello"]);
    await post("/api/kill", { id });

    const home = await post<SessionMeta>("/api/spawn", { agent: "fake", cwd: "~" });
    expect(home.data.cwd).toBe(os.homedir());
    await post("/api/kill", { id: home.data.id });

    expect(await post("/api/spawn", { agent: "fake", cwd: path.join(dir, "missing") })).toEqual({
      status: 400,
      data: { error: `Folder not found: ${path.join(dir, "missing")}` },
    });
    expect((await post("/api/spawn", { agent: "nope" })).data).toEqual({ error: 'Unknown agent "nope"' });
    expect((await post("/api/spawn", {})).status).toBe(400);
    expect((await post("/api/spawn", "{not json")).status).toBe(400);
    expect((await get("/api/thread?id=t999")).status).toBe(404);
    expect((await post("/api/prompt", { id: "t999", text: "x" })).status).toBe(404);
    expect((await post("/api/prompt", { id, text: "  " })).status).toBe(400);
    expect((await get("/api/nope")).status).toBe(404);
  }, 20000);

  test("spawn with worktree creates a branch and worktree, or says why it cannot", async () => {
    const r = await post<SessionMeta>("/api/spawn", { agent: "fake", cwd: repo, name: "My Task", worktree: true });
    expect(r.status).toBe(200);
    const git = r.data.git!;
    expect(git.repo).toBe(repo);
    expect(git.branch).toMatch(/^maestro\/my-task-[a-z0-9]+$/);
    expect(git.worktree.startsWith(path.join(dir, "worktrees"))).toBe(true);
    expect(r.data.cwd).toBe(git.worktree);
    expect(readFileSync(path.join(git.worktree, "a.txt"), "utf8")).toBe("a\n");
    await post("/api/kill", { id: r.data.id });

    const not = await post("/api/spawn", { agent: "fake", cwd: dir, worktree: true });
    expect(not.status).toBe(400);
    expect(not.data.error).toContain("is not inside a git repository");
  }, 20000);

  test("a PTY agent is spawned as a terminal session and rejects thread requests", async () => {
    const r = await post<SessionMeta>("/api/spawn", { agent: "bash", cwd: dir });
    expect(r.data).toMatchObject({ transport: "pty", status: "running" });
    expect(await get(`/api/thread?id=${r.data.id}`)).toEqual({ status: 400, data: { error: "Not a structured session" } });
    expect((await get(`/api/screen?id=${r.data.id}`)).status).toBe(200);
    expect((await post("/api/send", { id: r.data.id, data: "echo hi" })).data).toEqual({ ok: true });
    await post("/api/kill", { id: r.data.id });
  }, 20000);
});
