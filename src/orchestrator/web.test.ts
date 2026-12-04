import { fileURLToPath, pathToFileURL } from "node:url";
import { socketPath } from "./paths.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { encodeLine, type AgentInfo, type SessionMeta, type ThreadResponse } from "./protocol.ts";

const WEB = fileURLToPath(new URL("./web.ts", import.meta.url));
const FAKE = fileURLToPath(new URL("./core/testing/fake-agent.ts", import.meta.url));
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "podyum-w-")));
const repo = path.join(dir, "repo");
let web: ChildProcess;
let base = "";

type Reply<T> = { status: number; data: T };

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
  web = spawn("node", ["-e", `import(${JSON.stringify(pathToFileURL(WEB).href)}).then((m) => m.runWeb(${port}))`], {
    stdio: "ignore",
    env: {
      ...process.env,
      PODYUM_DIR: dir,
      PODYUM_NOTIFY: "off",
      PODYUM_ACP_AGENTS: JSON.stringify({ fake: { command: "node", args: [FAKE], name: "Fake" } }),
    },
  });
  await waitFor("web server", () => get("/api/list").then((r) => r.status === 200, () => false), 15000);
}, 20000);

afterAll(async () => {
  await new Promise<void>((resolve) => {
    const s = net.connect(socketPath(dir));
    s.once("connect", () => s.write(encodeLine({ id: "x", type: "shutdown" })));
    s.once("close", () => resolve());
    s.once("error", () => resolve());
  });
  web?.kill("SIGKILL");
  try {
    const pid = Number(readFileSync(path.join(dir, "daemon.pid"), "utf8"));
    if (pid) process.kill(pid, "SIGKILL");
  } catch {
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("web API", () => {
  test("only local pages may call it", async () => {
    expect((await call("GET", "/api/list", undefined, { origin: "https://example.com" })).status).toBe(403);
    expect((await call("POST", "/api/spawn", { agent: "bash" }, { origin: "https://example.com" })).status).toBe(403);
    expect((await call("GET", "/api/list", undefined, { host: "evil.example:80" })).status).toBe(403);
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
    expect(await post("/api/prompt", { id, text: `edit ${file}` })).toEqual({ status: 200, data: { ok: true, queued: false } });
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

  test("queue, unqueue, files, rename, kill → resume, search, remove", async () => {
    writeFileSync(path.join(repo, "notes.md"), "notes\n");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "main.ts"), "x\n");
    const id = (await post<SessionMeta>("/api/spawn", { agent: "fake", cwd: repo })).data.id;
    const thread = async () => (await get<ThreadResponse>(`/api/thread?id=${id}`)).data;
    const meta = async () => (await get<SessionMeta[]>("/api/list")).data.find((s) => s.id === id)!;
    const texts = async () => (await thread()).items.flatMap((i) => (i.kind === "message" ? [`${i.role}:${i.text}`] : []));
    await waitFor("running", async () => (await meta()).status === "running");
    const initial = await thread();
    expect(initial.state.queued).toEqual([]);
    await waitFor("commands", async () => (await thread()).state.commands.length === 2);

    expect((await get(`/api/files?id=${id}&q=`)).data).toEqual({ files: ["a.txt", "notes.md", "src/main.ts"] });
    expect((await get(`/api/files?id=${id}&q=MAIN`)).data).toEqual({ files: ["src/main.ts"] });
    expect((await get(`/api/files?id=${id}`)).status).toBe(200);
    expect((await get(`/api/files?id=${id}&q=${encodeURIComponent("../../etc")}`)).data).toEqual({ files: [] });
    expect(await get("/api/files?id=t999&q=a")).toEqual({ status: 404, data: { error: "No session t999" } });
    expect((await get("/api/files?q=a")).status).toBe(400);
    expect((await get(`/api/files?id=${id}&q=${"x".repeat(501)}`)).status).toBe(400);

    const linked = await post("/api/prompt", { id, text: "links @notes.md", files: ["notes.md"] });
    expect(linked).toEqual({ status: 200, data: { ok: true, queued: false } });
    await waitFor("links answer", async () => (await texts()).at(-1) === `agent:links=[{"name":"notes.md","uri":"${pathToFileURL(path.join(repo, "notes.md")).href}"}]`);
    expect(await post("/api/prompt", { id, text: "x", files: ["../a.txt"] })).toEqual({
      status: 400,
      data: { error: "The path is outside the working folder: ../a.txt" },
    });
    expect(await post("/api/prompt", { id, text: "x", files: ["nope.md"] })).toEqual({ status: 400, data: { error: "File not found: nope.md" } });
    expect((await post("/api/prompt", { id, text: "x", files: "notes.md" })).status).toBe(400);
    expect((await post("/api/prompt", { id, text: "x", files: [1] })).status).toBe(400);
    expect((await post("/api/prompt", { id, text: "x", files: Array.from({ length: 21 }, () => "notes.md") })).status).toBe(400);

    expect((await post("/api/prompt", { id, text: "hang" })).data).toEqual({ ok: true, queued: false });
    expect((await post("/api/prompt", { id, text: "first" })).data).toEqual({ ok: true, queued: true });
    expect((await post("/api/prompt", { id, text: "second" })).data).toEqual({ ok: true, queued: true });
    const queued = (await thread()).state.queued;
    expect(queued.map((q) => q.text)).toEqual(["first", "second"]);
    expect((await post("/api/unqueue", { id, queueId: queued[0]!.id })).data).toEqual({ ok: true });
    expect((await post("/api/unqueue", { id, queueId: queued[0]!.id })).status).toBe(400);
    expect((await post("/api/unqueue", { id })).status).toBe(400);
    for (let i = 0; i < 19; i++) await post("/api/prompt", { id, text: `fill ${i}` });
    expect(await post("/api/prompt", { id, text: "overflow" })).toEqual({ status: 409, data: { error: "The queue is full" } });
    await post("/api/cancel", { id });
    await waitFor("stopped", async () => !(await thread()).state.activeTurn);
    expect((await thread()).state.queued).toEqual([]);

    expect((await post("/api/rename", { id, name: " Web thread " })).data).toEqual({ ok: true });
    expect((await meta()).name).toBe("Web thread");
    expect(await post("/api/rename", { id, name: "" })).toEqual({ status: 400, data: { error: "The name must be 1 to 120 characters" } });
    expect((await post("/api/rename", { id })).status).toBe(400);
    expect((await post("/api/rename", { id: "t999", name: "x" })).status).toBe(404);

    await post("/api/kill", { id });
    await waitFor("exited", async () => (await meta()).status === "exited");
    expect(await meta()).toMatchObject({ resumable: true, exitCode: 0 });
    expect((await post("/api/resume", { id })).data).toEqual({ ok: true });
    await waitFor("running again", async () => (await meta()).status === "running");
    expect((await meta()).resumable).toBe(false);
    expect((await post("/api/resume", { id: "t999" })).status).toBe(404);
    await post("/api/kill", { id });
    await waitFor("exited again", async () => (await meta()).status === "exited");
    expect((await post("/api/prompt", { id, text: "Unmistakable Needle here" })).data).toEqual({ ok: true, queued: true });
    await waitFor("woken answer", async () => (await texts()).at(-1) === "agent:echo: Unmistakable Needle here");

    const found = await get<{ matches: { id: string; itemId: string; role: string; snippet: string }[] }>("/api/search?q=unmistakable%20NEEDLE");
    expect(found.status).toBe(200);
    expect(found.data.matches.map((m) => [m.id, m.role, m.snippet])).toEqual([
      [id, "agent", "echo: Unmistakable Needle here"],
      [id, "user", "Unmistakable Needle here"],
    ]);
    const items = (await thread()).items;
    expect(items.find((i) => i.id === found.data.matches[0]!.itemId)).toMatchObject({ kind: "message", role: "agent" });
    expect((await get("/api/search?q=u")).data).toEqual({ matches: [] });
    expect((await get("/api/search")).data).toEqual({ matches: [] });
    expect((await get(`/api/search?q=${"y".repeat(201)}`)).data).toEqual({ matches: [] });
    expect((await get("/api/search?q=zzz-not-there")).data).toEqual({ matches: [] });

    expect((await post("/api/remove", { id })).data).toEqual({ ok: true });
    expect((await get<SessionMeta[]>("/api/list")).data.some((s) => s.id === id)).toBe(false);
    expect((await get(`/api/thread?id=${id}`)).status).toBe(404);
    expect((await post("/api/remove", { id })).status).toBe(404);
    expect((await get("/api/search?q=unmistakable")).data).toEqual({ matches: [] });
    expect((await call("POST", "/api/remove", { id: "t1" }, { origin: "https://example.com" })).status).toBe(403);
    expect((await call("GET", "/api/search?q=abc", undefined, { origin: "http://localhost:5173" })).status).toBe(403);
  }, 30000);

  test("spawn with worktree creates a branch and worktree, or says why it cannot", async () => {
    const r = await post<SessionMeta>("/api/spawn", { agent: "fake", cwd: repo, name: "My Task", worktree: true });
    expect(r.status).toBe(200);
    const git = r.data.git!;
    expect(git.repo).toBe(realpathSync.native(repo));
    expect(git.branch).toMatch(/^podyum\/my-task-[a-z0-9]+$/);
    expect(git.worktree.startsWith(path.join(dir, "worktrees"))).toBe(true);
    expect(r.data.cwd).toBe(git.worktree);
    expect(readFileSync(path.join(git.worktree, "a.txt"), "utf8")).toBe("a\n");
    await post("/api/kill", { id: r.data.id });

    const not = await post("/api/spawn", { agent: "fake", cwd: dir, worktree: true });
    expect(not.status).toBe(400);
    expect(not.data.error).toContain("is not inside a git repository");
  }, 20000);

  test("compare starts each agent in its own worktree with one group", async () => {
    const r = await post<{ group: string; sessions: SessionMeta[] }>("/api/compare", { agents: ["fake", "fake"], cwd: repo, prompt: "hello" });
    expect(r.data).toMatchObject({ group: expect.any(String) });
    expect(r.data.sessions.map((m) => m.agent)).toEqual(["fake", "fake"]);
    expect(new Set(r.data.sessions.map((m) => m.git!.worktree)).size).toBe(2);
    expect(r.data.sessions.map((m) => [m.group, m.transport])).toEqual([[r.data.group, "acp"], [r.data.group, "acp"]]);
    for (const m of r.data.sessions) await post("/api/kill", { id: m.id });
    expect((await post("/api/compare", { agents: ["fake"], cwd: repo, prompt: "x" })).status).toBe(400);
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
