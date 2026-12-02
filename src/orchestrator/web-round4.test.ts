import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { encodeLine, type SessionMeta } from "./protocol.ts";
import { sleep, testEnv, waitFor } from "./core/testing/harness.ts";

// The web server and its daemon as real processes on a private state dir, with
// the fake agents in the catalog. `bash` is a built-in PTY agent, always there.
const WEB = new URL("./web.ts", import.meta.url).pathname;
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-w4-")));
const repo = path.join(dir, "repo");
let web: ChildProcess;
let base = "";
let host = "";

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

/** A raw request that returns status, headers and the body as bytes (for vendor assets). */
function raw(method: string, url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(base + url, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

type SseEvent = { event: string; data: any };

/** An open SSE stream: collects events, lets a test wait for one, and can be closed. */
type Stream = {
  status: number;
  contentType?: string;
  error?: any; // JSON body when the server answered an error instead of a stream
  events: SseEvent[];
  data: () => string; // every `data` event's `d` field, in order, joined
  waitFor: (what: string, pred: () => boolean, ms?: number) => Promise<void>;
  ended: () => boolean;
  close: () => void;
};

function openStream(url: string, headers: Record<string, string> = {}): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = http.request(base + url, { method: "GET", headers }, (res) => {
      const status = res.statusCode || 0;
      const contentType = String(res.headers["content-type"] || "");
      if (!contentType.includes("text/event-stream")) {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let error: any;
          try {
            error = JSON.parse(text);
          } catch {
            error = text;
          }
          resolve({ status, contentType, error, events: [], data: () => "", waitFor: async () => {}, ended: () => true, close: () => req.destroy() });
        });
        return;
      }
      const events: SseEvent[] = [];
      let buf = "";
      let done = false;
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          let ev = "message";
          let dataLine = "";
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) continue; // comment / ping
            if (line.startsWith("event:")) ev = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
          }
          if (dataLine) events.push({ event: ev, data: JSON.parse(dataLine) });
        }
      });
      res.on("end", () => (done = true));
      res.on("close", () => (done = true));
      const stream: Stream = {
        status,
        contentType,
        events,
        data: () => events.filter((e) => e.event === "data").map((e) => String(e.data.d)).join(""),
        waitFor: async (what, pred, ms = 10000) => {
          const deadline = Date.now() + ms;
          while (!pred()) {
            if (Date.now() > deadline) throw new Error(`stream timed out waiting for ${what}`);
            await new Promise((r) => setTimeout(r, 20));
          }
        },
        ended: () => done,
        close: () => req.destroy(),
      };
      resolve(stream);
    });
    req.on("error", reject);
    req.end();
  });
}

async function newBash(): Promise<string> {
  const spawned = await post<SessionMeta>("/api/spawn", { agent: "bash", cwd: repo });
  expect(spawned.status).toBe(200);
  expect(spawned.data.transport).toBe("pty");
  await waitFor("running", async () => (await list()).find((s) => s.id === spawned.data.id)?.status === "running");
  return spawned.data.id;
}

async function newAcp(): Promise<string> {
  const spawned = await post<SessionMeta>("/api/spawn", { agent: "fake", cwd: repo });
  expect(spawned.status).toBe(200);
  await waitFor("running", async () => (await list()).find((s) => s.id === spawned.data.id)?.status === "running");
  return spawned.data.id;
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
  host = `127.0.0.1:${port}`;
  base = `http://${host}`;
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
    // removed on a clean shutdown
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("terminal stream (SSE)", () => {
  test("screen first, then byte-exact output, then exit when the session is killed", async () => {
    const id = await newBash();
    const s = await openStream(`/api/pty/stream?id=${id}`);
    expect(s.status).toBe(200);
    expect(s.contentType).toContain("text/event-stream");

    // The first event is the screen snapshot, with the session's size.
    await s.waitFor("screen", () => s.events.length >= 1);
    expect(s.events[0]!.event).toBe("screen");
    expect(typeof s.events[0]!.data.d).toBe("string");
    expect(s.events[0]!.data.cols).toBe(120);
    expect(s.events[0]!.data.rows).toBe(32);

    // Produce the tricky bytes as command OUTPUT (octal escapes in printf), so we
    // never type control bytes as shell input: an ESC colour, a CR, an emoji
    // (4 UTF-8 bytes = one surrogate pair), and a NUL. node-pty's decoder never
    // hands us half a codepoint, and our JSON+SSE framing preserves the rest
    // byte-for-byte regardless of how the PTY chunked it.
    await post("/api/send", { id, data: "printf 'BEGIN\\033[31mX\\rY\\360\\237\\230\\200Z[\\0]W END\\n'", enter: true });
    await s.waitFor("output", () => s.data().includes("BEGIN") && s.data().includes("END"));
    const text = s.data();
    expect(text).toContain("\u001b[31mX\rY"); // ESC sequence + CR survive
    expect(text).toContain("\u{1F600}"); // emoji (surrogate pair) survives
    expect(text.includes("\u0000")).toBe(true); // NUL byte round-trips through the stream

    // Killing the session ends the stream with an `exit` event.
    await post("/api/kill", { id });
    await s.waitFor("exit", () => s.events.some((e) => e.event === "exit"));
    const exit = s.events.find((e) => e.event === "exit")!;
    expect(typeof exit.data.code).toBe("number");
    await s.waitFor("stream end", () => s.ended());
    s.close();
  }, 30000);

  test("a resize is reflected in a freshly opened stream's screen event", async () => {
    const id = await newBash();
    expect(await post("/api/resize", { id, cols: 100, rows: 40 })).toMatchObject({ status: 200 });
    const s = await openStream(`/api/pty/stream?id=${id}`);
    await s.waitFor("screen", () => s.events.length >= 1);
    expect(s.events[0]!.data).toMatchObject({ cols: 100, rows: 40 });
    s.close();
    await post("/api/kill", { id });
  }, 20000);

  test("two streams on one session both receive the data", async () => {
    const id = await newBash();
    const a = await openStream(`/api/pty/stream?id=${id}`);
    const b = await openStream(`/api/pty/stream?id=${id}`);
    await a.waitFor("a screen", () => a.events.length >= 1);
    await b.waitFor("b screen", () => b.events.length >= 1);
    await post("/api/send", { id, data: "echo both-$((2*11))", enter: true });
    await a.waitFor("a data", () => a.data().includes("both-22"));
    await b.waitFor("b data", () => b.data().includes("both-22"));
    a.close();
    b.close();
    await post("/api/kill", { id });
  }, 20000);

  test("a disconnecting client leaves the session usable by a new stream", async () => {
    const id = await newBash();
    const first = await openStream(`/api/pty/stream?id=${id}`);
    await first.waitFor("screen", () => first.events.length >= 1);
    first.close(); // the browser goes away
    await sleep(200); // the daemon releases the follow
    const second = await openStream(`/api/pty/stream?id=${id}`);
    await second.waitFor("screen", () => second.events.length >= 1);
    await post("/api/send", { id, data: "echo again-$((3*3))", enter: true });
    await second.waitFor("data", () => second.data().includes("again-9"));
    second.close();
    await post("/api/kill", { id });
  }, 20000);

  test("errors before the stream are normal JSON; a non-PTY session and an unknown id are refused", async () => {
    const unknown = await openStream("/api/pty/stream?id=t999");
    expect(unknown.status).toBe(404);
    expect(unknown.error).toEqual({ error: "No session t999" });

    const acp = await newAcp();
    const notTerm = await openStream(`/api/pty/stream?id=${acp}`);
    expect(notTerm.status).toBe(400);
    expect(notTerm.error).toEqual({ error: "Not a terminal session" });

    const missing = await openStream("/api/pty/stream");
    expect(missing.status).toBe(400);
    expect(missing.error).toEqual({ error: "Missing id" });
  }, 20000);

  test("a cross-origin request is refused with 403", async () => {
    const id = await newBash();
    const r = await raw("GET", `/api/pty/stream?id=${id}`, { Origin: "http://evil.example", Host: host });
    expect(r.status).toBe(403);
    await post("/api/kill", { id });
  }, 20000);
});

describe("vendor assets", () => {
  test("the three files are served with the right content types; anything else under /vendor/ is 404", async () => {
    const js = await raw("GET", "/vendor/xterm.js");
    expect(js.status).toBe(200);
    expect(String(js.headers["content-type"])).toContain("javascript");
    expect(String(js.headers["cache-control"])).toContain("max-age=");
    expect(js.body.length).toBeGreaterThan(1000);

    const css = await raw("GET", "/vendor/xterm.css");
    expect(css.status).toBe(200);
    expect(String(css.headers["content-type"])).toContain("text/css");
    expect(css.body.length).toBeGreaterThan(100);

    const fit = await raw("GET", "/vendor/addon-fit.js");
    expect(fit.status).toBe(200);
    expect(String(fit.headers["content-type"])).toContain("javascript");
    expect(fit.body.length).toBeGreaterThan(100);

    for (const p of ["/vendor/other.js", "/vendor/xterm.map", "/vendor/", "/vendor/xterm.mjs"]) {
      const r = await raw("GET", p);
      expect([p, r.status]).toEqual([p, 404]);
    }
  }, 20000);
});

describe("pins and archive (HTTP)", () => {
  test("flags are set, unset, listed in metadata, and un-archive on a new prompt", async () => {
    const id = await newAcp();
    expect((await list()).find((s) => s.id === id)?.pinned).toBeUndefined();

    expect(await post("/api/flag", { id, pinned: true })).toEqual({ status: 200, data: { ok: true } });
    expect((await list()).find((s) => s.id === id)?.pinned).toBe(true);

    expect(await post("/api/flag", { id, archived: true })).toEqual({ status: 200, data: { ok: true } });
    let meta = (await list()).find((s) => s.id === id);
    expect(meta?.pinned).toBe(true);
    expect(meta?.archived).toBe(true);

    // Unset pinned on its own; archived stays.
    await post("/api/flag", { id, pinned: false });
    meta = (await list()).find((s) => s.id === id);
    expect(meta?.pinned).toBeUndefined();
    expect(meta?.archived).toBe(true);

    // A new prompt un-archives the thread.
    await post("/api/prompt", { id, text: "hello" });
    await waitFor("un-archived", async () => (await list()).find((s) => s.id === id)?.archived === undefined);

    // Bad input and unknown ids are named errors.
    expect(await post("/api/flag", { id, pinned: "yes" })).toEqual({ status: 400, data: { error: "pinned must be true or false" } });
    expect(await post("/api/flag", { id, archived: 1 })).toEqual({ status: 400, data: { error: "archived must be true or false" } });
    expect(await post("/api/flag", { pinned: true })).toEqual({ status: 400, data: { error: "Missing id" } });
    expect(await post("/api/flag", { id: "t999", pinned: true })).toEqual({ status: 404, data: { error: "No session t999" } });
  }, 20000);

  test("a PTY session's flags last for the life of the session", async () => {
    const id = await newBash();
    await post("/api/flag", { id, pinned: true, archived: true });
    const meta = (await list()).find((s) => s.id === id);
    expect(meta?.pinned).toBe(true);
    expect(meta?.archived).toBe(true);
    await post("/api/kill", { id });
  }, 20000);
});
