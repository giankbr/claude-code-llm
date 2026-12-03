import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { encodeLine, type SessionMeta, type Settings, type ThreadItem, type ThreadResponse } from "./protocol.ts";
import { alive, notifications, sleep, testEnv, waitFor } from "./core/testing/harness.ts";

// The web server and its daemon as real processes on a private state dir, with
// the fake agents in the catalog ("fake" takes images, "plain" does not).
const WEB = new URL("./web.ts", import.meta.url).pathname;
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-w3-")));
const repo = path.join(dir, "repo");
let web: ChildProcess;
let base = "";

type Reply<T> = { status: number; data: T };

function call<T = any>(method: string, url: string, body?: unknown): Promise<Reply<T>> {
  return new Promise((resolve, reject) => {
    const req = http.request(base + url, { method }, (res) => {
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
const list = async () => (await get<SessionMeta[]>("/api/list")).data;
const thread = async (id: string) => (await get<ThreadResponse>(`/api/thread?id=${id}`)).data;

async function newThread(agent: string, name?: string): Promise<string> {
  const spawned = await post<SessionMeta>("/api/spawn", { agent, cwd: repo, name });
  expect(spawned.status).toBe(200);
  const id = spawned.data.id;
  await waitFor("running", async () => (await list()).find((s) => s.id === id)?.status === "running");
  return id;
}

/** Wait until the thread is at rest and its last item is an agent message; returns that text. */
async function answer(id: string, after: number): Promise<string> {
  const t = await waitFor("answer", async () => {
    const r = await thread(id);
    const last = r.items.at(-1);
    return !r.state.activeTurn && r.state.queued.length === 0 && r.items.length > after && last?.kind === "message" && last.role === "agent" && r;
  });
  return (t.items.at(-1) as Extract<ThreadItem, { kind: "message" }>).text;
}

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (bytes = 64) => Buffer.concat([PNG_HEAD, Buffer.alloc(bytes - PNG_HEAD.length, 1)]).toString("base64");
const gif = Buffer.from("GIF89a\u0001\u0000\u0001\u0000;", "latin1").toString("base64");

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
  web = spawn("node", ["-e", `import(${JSON.stringify(WEB)}).then((m) => m.runWeb(${port}))`], { stdio: "ignore", env: testEnv(dir) });
  await waitFor("web server", () => get("/api/list").then((r) => r.status === 200, () => false), 15000);
}, 20000);

afterAll(async () => {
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
    // the pid file is removed on a clean shutdown
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("terminal for a thread (HTTP)", () => {
  test("POST /api/terminal creates once and reuses; screen, send, resize and kill work on it; it ends with the thread", async () => {
    const id = await newThread("fake");
    const made = await post<SessionMeta>("/api/terminal", { id });
    expect(made.status).toBe(200);
    expect(made.data).toMatchObject({ transport: "pty", attachedTo: id, cwd: repo, status: "running" });
    const term = made.data.id;
    expect((await post<SessionMeta>("/api/terminal", { id })).data.id).toBe(term);
    expect((await list()).filter((s) => s.attachedTo === id).map((s) => s.id)).toEqual([term]);

    const screen = async () => (await get<{ screen: string }>(`/api/screen?id=${term}`)).data.screen;
    expect(await post("/api/send", { id: term, data: "echo out-$((6*7))" })).toEqual({ status: 200, data: { ok: true } });
    await waitFor("output", async () => (await screen()).includes("out-42"));

    expect(await post("/api/resize", { id: term, cols: 97, rows: 31 })).toEqual({ status: 200, data: { ok: true } });
    await post("/api/send", { id: term, data: "echo size=$(stty size | tr ' ' x)" });
    await waitFor("new size", async () => (await screen()).includes("size=31x97"));
    for (const body of [
      { id: term, cols: 19, rows: 31 }, { id: term, cols: 401, rows: 31 }, { id: term, cols: 80, rows: 4 }, { id: term, cols: 80, rows: 201 },
      { id: term, cols: 80.5, rows: 24 }, { id: term, cols: "80", rows: 24 }, { id: term, rows: 24 }, { id: term, cols: 80 },
    ]) {
      const r = await post<{ error: string }>("/api/resize", body);
      expect([body, r.status]).toEqual([body, 400]);
      expect(r.data.error).toMatch(/^(cols must be a whole number from 20 to 400|rows must be a whole number from 5 to 200)$/);
    }
    expect(await post("/api/resize", { id: term, cols: 20, rows: 5 })).toMatchObject({ status: 200 });
    expect(await post("/api/resize", { id: term, cols: 400, rows: 200 })).toMatchObject({ status: 200 });
    expect(await post("/api/resize", { id, cols: 80, rows: 24 })).toEqual({ status: 400, data: { error: "Not a terminal session" } });
    expect(await post("/api/resize", { id: "t999", cols: 80, rows: 24 })).toEqual({ status: 404, data: { error: "No session t999" } });
    expect(await post("/api/resize", { cols: 80, rows: 24 })).toEqual({ status: 400, data: { error: "Missing id" } });

    expect(await post("/api/terminal", { id: term })).toEqual({ status: 400, data: { error: "That is a terminal, not a thread" } });
    expect(await post("/api/terminal", { id: "t999" })).toEqual({ status: 404, data: { error: "No session t999" } });
    expect(await post("/api/terminal", {})).toEqual({ status: 400, data: { error: "Missing id" } });

    // Kill it: the thread stays as it was, and the next request gets a new shell.
    const before = (await thread(id)).items;
    expect(await post("/api/kill", { id: term })).toEqual({ status: 200, data: { ok: true } });
    await waitFor("terminal exit", async () => (await list()).find((s) => s.id === term)?.status === "exited");
    await sleep(200);
    expect((await thread(id)).items).toEqual(before);
    const next = (await post<SessionMeta>("/api/terminal", { id })).data;
    expect(next.id).not.toBe(term);
    expect((await list()).some((s) => s.id === term)).toBe(false);

    expect(await post("/api/remove", { id })).toEqual({ status: 200, data: { ok: true } });
    expect((await list()).some((s) => s.id === id || s.attachedTo === id)).toBe(false);
    await waitFor("shell gone", () => !alive(next.pid!));
  }, 30000);

  test("POST /api/terminal/new always makes a fresh terminal, so a thread can show several", async () => {
    const id = await newThread("fake");
    const a = (await post<SessionMeta>("/api/terminal", { id })).data;
    const b = (await post<SessionMeta>("/api/terminal/new", { id })).data;
    const c = (await post<SessionMeta>("/api/terminal/new", { id })).data;
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    for (const t of [a, b, c]) expect(t).toMatchObject({ transport: "pty", attachedTo: id, cwd: repo, status: "running" });
    // all three are listed under the thread; /api/terminal still returns the first
    expect(new Set((await list()).filter((s) => s.attachedTo === id).map((s) => s.id))).toEqual(new Set([a.id, b.id, c.id]));
    expect((await post<SessionMeta>("/api/terminal", { id })).data.id).toBe(a.id);
    expect(await post("/api/terminal/new", { id: "t999" })).toEqual({ status: 404, data: { error: "No session t999" } });
    expect(await post("/api/terminal/new", { id: a.id })).toEqual({ status: 400, data: { error: "That is a terminal, not a thread" } });
    // removing the thread ends every terminal it had
    expect(await post("/api/remove", { id })).toEqual({ status: 200, data: { ok: true } });
    expect((await list()).some((s) => s.attachedTo === id)).toBe(false);
  }, 30000);
});

describe("attachments (HTTP)", () => {
  test("images reach an agent that accepts them, after the text; the thread keeps only their number", async () => {
    const id = await newThread("fake");
    expect((await thread(id)).state.prompt).toEqual({ image: true });
    const a = png(1000);
    const sent = await post("/api/prompt", { id, text: "images please", images: [{ mime: "image/png", data: a }, { mime: "image/gif", data: gif }] });
    expect(sent).toEqual({ status: 200, data: { ok: true, queued: false } });
    expect(JSON.parse((await answer(id, 0)).replace("images=", ""))).toEqual([
      { mime: "image/png", bytes: 1000 },
      { mime: "image/gif", bytes: Buffer.from(gif, "base64").length },
    ]);
    const t = await thread(id);
    expect(t.items.find((i) => i.kind === "message" && i.role === "user")).toMatchObject({ text: "images please", images: 2 });
    expect(JSON.stringify(t)).not.toContain(a.slice(0, 200));

    // Files and images together; a message without images has no `images`.
    await post("/api/prompt", { id, text: "images and a file", files: ["a.txt"], images: [{ mime: "image/png", data: a }] });
    expect(JSON.parse((await answer(id, t.items.length)).replace("images=", ""))).toEqual([{ mime: "image/png", bytes: 1000 }]);
    const n = (await thread(id)).items.length;
    await post("/api/prompt", { id, text: "images none" });
    expect(await answer(id, n)).toBe("images=[]");
    expect("images" in (await thread(id)).items.findLast((i) => i.kind === "message" && i.role === "user")!).toBe(false);

    // Queued behind a running turn: the count shows in the queue, the data goes out with the message.
    const m = (await thread(id)).items.length;
    await post("/api/prompt", { id, text: "slow" });
    expect((await post("/api/prompt", { id, text: "images later", images: [{ mime: "image/png", data: a }] })).data).toEqual({ ok: true, queued: true });
    expect((await thread(id)).state.queued).toEqual([{ id: expect.any(String), text: "images later", images: 1 }]);
    await waitFor("queued message sent", async () => (await thread(id)).items.some((i) => i.kind === "message" && i.role === "user" && i.text === "images later"));
    expect(JSON.parse((await answer(id, m + 2)).replace("images=", ""))).toEqual([{ mime: "image/png", bytes: 1000 }]);
    expect((await thread(id)).items.findLast((i) => i.kind === "message" && i.role === "user")).toMatchObject({ text: "images later", images: 1 });

    // Nothing of the image data is on disk.
    await sleep(700); // past the store's debounce
    const stored = readFileSync(path.join(dir, "threads", `${id}.json`), "utf8");
    expect(stored).toContain("images please");
    expect(stored).not.toContain(a.slice(0, 200));
  }, 30000);

  test("an agent that does not accept images refuses them, and nothing is sent", async () => {
    const id = await newThread("plain");
    expect((await thread(id)).state.prompt).toEqual({ image: false });
    const before = (await thread(id)).items.length;
    expect(await post("/api/prompt", { id, text: "images", images: [{ mime: "image/png", data: png() }] })).toEqual({ status: 400, data: { error: "plain does not accept images." } });
    await sleep(200);
    const t = await thread(id);
    expect(t.items.length).toBe(before);
    expect(t.state).toMatchObject({ activeTurn: false, queued: [] });
    // an empty list is no image at all
    expect((await post("/api/prompt", { id, text: "images", images: [] })).status).toBe(200);
    expect(await answer(id, before)).toBe("images=[]");
  }, 20000);

  test("limits and bad input are 400s that name the problem; nothing is sent", async () => {
    const id = await newThread("fake");
    const before = (await thread(id)).items.length;
    const good = { mime: "image/png", data: png() };
    const cases: [unknown, string][] = [
      [Array.from({ length: 7 }, () => good), "At most 6 images can be added to one message."],
      ["x", "The images must be a list."],
      [[good, { mime: "image/svg+xml", data: png() }], 'Image 2 has "image/svg+xml". Only PNG, JPEG, GIF and WebP images can be attached.'],
      [[{ mime: "application/pdf", data: png() }], 'Image 1 has "application/pdf". Only PNG, JPEG, GIF and WebP images can be attached.'],
      [[{ mime: "image/png", data: "@@not base64@@" }], "Image 1 is not valid base64."],
      [[{ mime: "image/png", data: `data:image/png;base64,${png()}` }], 'Image 1 must be plain base64, without the "data:" prefix.'],
      [[{ mime: "image/png", data: "" }], "Image 1 is empty."],
      [[{ mime: "image/jpeg", data: png() }], "Image 1 is not a JPEG file."],
      [[{ mime: "image/png", data: png(5 * 1024 * 1024 + 1) }], "Image 1 is too large (at most 5 MB)."],
    ];
    for (const [images, error] of cases) {
      expect(await post("/api/prompt", { id, text: "images", images })).toEqual({ status: 400, data: { error } });
    }
    expect((await thread(id)).items.length).toBe(before);

    // Exactly 5 MB is fine (a body far above the 2 MB cap of the other routes).
    const big = png(5 * 1024 * 1024);
    expect(await post("/api/prompt", { id, text: "images big", images: [{ mime: "image/png", data: big }, good] })).toEqual({ status: 200, data: { ok: true, queued: false } });
    expect(JSON.parse((await answer(id, before)).replace("images=", ""))).toEqual([{ mime: "image/png", bytes: 5 * 1024 * 1024 }, { mime: "image/png", bytes: 64 }]);

    // 20 MB of images together is the most one message can carry: four of the full size pass, a fifth does not.
    const four = Array.from({ length: 4 }, () => ({ mime: "image/png", data: big }));
    const n = (await thread(id)).items.length;
    expect(await post("/api/prompt", { id, text: "images four", images: four })).toEqual({ status: 200, data: { ok: true, queued: false } });
    expect(JSON.parse((await answer(id, n)).replace("images=", ""))).toEqual(four.map(() => ({ mime: "image/png", bytes: 5 * 1024 * 1024 })));
    const m = (await thread(id)).items.length;
    expect(await post("/api/prompt", { id, text: "images five", images: [...four, { mime: "image/png", data: big }] })).toEqual({
      status: 400,
      data: { error: "The images are too large together (at most 20 MB in one message)." },
    });
    expect((await thread(id)).items.length).toBe(m);
    expect((await list()).find((s) => s.id === id)?.status).toBe("running");

    // The larger cap is for /api/prompt only, and it ends at 40 MB; the text keeps a limit of its own.
    const three = "x".repeat(3 * 1024 * 1024);
    expect(await post("/api/rename", { id, name: three })).toEqual({ status: 413, data: { error: "The request is too large" } });
    expect(await post("/api/settings", { defaultAgent: three })).toEqual({ status: 413, data: { error: "The request is too large" } });
    expect(await post("/api/prompt", { id, text: three })).toEqual({ status: 400, data: { error: "The message is too long (at most 1,000,000 characters)." } });
    expect((await post("/api/prompt", { id, text: "y".repeat(1_000_000) })).status).toBe(200);
    await waitFor("idle", async () => !(await thread(id)).state.activeTurn);
    expect(await post("/api/prompt", { id, text: "x".repeat(41 * 1024 * 1024) })).toEqual({ status: 413, data: { error: "The request is too large" } });
    expect((await thread(id)).items.length).toBe(m + 2);
    expect((await get("/api/list")).status).toBe(200);
  }, 60000);
});

describe("settings (HTTP)", () => {
  test("GET gives the settings; POST merges a partial object, validates and saves", async () => {
    const defaults: Settings = { textSize: "normal", theme: "dark", notify: { needsYou: true, done: true }, mcpServers: [] };
    expect(await get("/api/settings")).toEqual({ status: 200, data: defaults });

    const one = await post<Settings>("/api/settings", { theme: "light", notify: { needsYou: false }, somethingElse: true });
    expect(one).toEqual({ status: 200, data: { ...defaults, theme: "light", notify: { needsYou: false, done: true } } });
    const two = await post<Settings>("/api/settings", {
      defaultAgent: "fake",
      mcpServers: [{ name: "docs", command: "npx", args: ["-y", "docs-server"], env: { API_KEY: "k" } }, { id: "mine", name: "off", command: "x", enabled: false }],
    });
    expect(two.status).toBe(200);
    expect(two.data).toEqual({
      defaultAgent: "fake",
      textSize: "normal",
      theme: "light",
      notify: { needsYou: false, done: true },
      mcpServers: [
        { id: expect.stringMatching(/^mcp-/), name: "docs", enabled: true, command: "npx", args: ["-y", "docs-server"], env: { API_KEY: "k" } },
        { id: "mine", name: "off", enabled: false, command: "x", args: [], env: {} },
      ],
    });
    expect((await get("/api/settings")).data).toEqual(two.data);

    for (const [body, error] of [
      [{ textSize: "big" }, 'textSize must be "small", "normal" or "large".'],
      [{ theme: "solarized" }, 'theme must be "dark" or "light".'],
      [{ notify: { done: "no" } }, "notify.done must be true or false."],
      [{ mcpServers: [{ name: "a", command: "" }] }, "mcpServers[0].command must not be empty."],
      [{ mcpServers: [{ name: "a", command: "x" }, { name: "a", command: "y" }] }, 'mcpServers[1].name "a" is used twice. Each server needs its own name.'],
      [{ mcpServers: Array.from({ length: 31 }, (_, i) => ({ name: `s${i}`, command: "x" })) }, "mcpServers can have at most 30 servers."],
    ] as const) {
      expect(await post("/api/settings", body)).toEqual({ status: 400, data: { error } });
    }
    expect(await call("POST", "/api/settings", "[1]")).toEqual({ status: 400, data: { error: "The request body must be a JSON object" } });
    // a refused change changes nothing
    expect((await get("/api/settings")).data).toEqual(two.data);

    const file = path.join(dir, "settings.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(two.data);

    // back to what the other tests expect
    await post("/api/settings", { notify: { needsYou: true, done: true }, mcpServers: [] });
  }, 20000);
});

describe("presence (HTTP)", () => {
  test("a page that reports the thread as visible keeps its notifications away", async () => {
    expect(await post("/api/presence", {})).toEqual({ status: 400, data: { error: "visible must be true or false" } });
    expect(await post("/api/presence", { visible: "yes" })).toEqual({ status: 400, data: { error: "visible must be true or false" } });

    const seen = await newThread("fake", "Seen thread");
    const unseen = await newThread("fake", "Unseen thread");
    expect(await post("/api/presence", { visible: true, id: seen })).toEqual({ status: 200, data: { ok: true } });
    for (const id of [seen, unseen]) {
      await post("/api/prompt", { id, text: "hang" });
      await waitFor("blocked", async () => (await list()).find((s) => s.id === id)?.agentState === "blocked");
    }
    await waitFor("notification", () => notifications(dir).some((n) => n.title === "Unseen thread"));
    await sleep(200);
    const mine = notifications(dir).filter((n) => n.title === "Seen thread" || n.title === "Unseen thread");
    expect(mine).toEqual([{ title: "Unseen thread", text: "Needs you: Run rm" }]);
    for (const id of [seen, unseen]) await post("/api/cancel", { id });

    // visible without a thread, or hidden, hides nothing
    expect((await post("/api/presence", { visible: true })).status).toBe(200);
    expect((await post("/api/presence", { visible: false, id: seen })).status).toBe(200);
  }, 30000);
});

describe("workspace routes (HTTP)", () => {
  test("workspace paths go to the workspace module; the git panel's routes still answer", async () => {
    const id = await newThread("fake");
    // gitapi as before
    const status = await get(`/api/git/status?id=${id}`);
    expect(status.status).toBe(200);
    expect(status.data).toMatchObject({ isRepo: true });
    expect((await get(`/api/git/diff?id=${id}&path=a.txt`)).status).toBe(200);
    // an unknown thread is a 404 on every workspace path, never a 500
    for (const url of ["/api/fs/tree?id=t999", "/api/fs/file?id=t999&path=a.txt", "/api/git/log?id=t999", "/api/git/pr?id=t999", "/api/checkpoints?id=t999"]) {
      const r = await get<{ error: string }>(url);
      expect([url, r.status]).toEqual([url, 404]);
      expect(typeof r.data.error).toBe("string");
    }
    for (const url of ["/api/git/pr/merge", "/api/checkpoints/restore"]) {
      expect([url, (await post(url, { id: "t999" })).status]).toEqual([url, 404]);
    }
  }, 20000);
});
