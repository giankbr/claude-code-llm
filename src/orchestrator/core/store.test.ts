import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readStored, STORE_VERSION, ThreadStore, type StoredSession } from "./store.ts";
import { Thread } from "./thread.ts";

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-store-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
const freshDir = () => path.join(root, `d${++n}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function record(id: string, thread = new Thread(), extra: Partial<StoredSession["meta"]> = {}): StoredSession {
  return {
    version: STORE_VERSION,
    meta: { id, agent: "fake", command: "node", args: ["x"], cwd: "/tmp", createdAt: 1, ...extra },
    acpSessionId: `acp-${id}`,
    thread: thread.serialise(),
  };
}

/** A store over a map of live records, counting how often each session is asked for. */
function setup(debounceMs = 30) {
  const dir = freshDir();
  const live = new Map<string, StoredSession>();
  const asked: string[] = [];
  const logs: string[] = [];
  const store = new ThreadStore(
    dir,
    (id) => {
      asked.push(id);
      return live.get(id);
    },
    { debounceMs, log: (l) => logs.push(l) }
  );
  const read = (id: string) => JSON.parse(readFileSync(path.join(dir, `${id}.json`), "utf8")) as StoredSession;
  return { dir, live, asked, logs, store, read };
}

describe("ThreadStore", () => {
  test("flush writes the session and the index; load reads it back", async () => {
    const { dir, live, store, read } = setup();
    const thread = new Thread();
    thread.startTurn("hello");
    thread.apply({ sessionUpdate: "session_info_update", title: "Greeting" });
    live.set("t1", record("t1", thread, { name: "demo" }));
    await store.flush("t1");

    expect(read("t1")).toMatchObject({ version: 1, acpSessionId: "acp-t1", meta: { id: "t1", name: "demo" } });
    expect(JSON.parse(readFileSync(path.join(dir, "index.json"), "utf8"))).toEqual({
      version: 1,
      sessions: [{ id: "t1", agent: "fake", cwd: "/tmp", createdAt: 1, name: "demo", title: "Greeting" }],
    });
    expect(readdirSync(dir).sort()).toEqual(["index.json", "t1.json"]); // no temp file left

    const loaded = new ThreadStore(dir, () => undefined, { log: () => {} }).load();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ acpSessionId: "acp-t1", meta: { id: "t1", agent: "fake", name: "demo", args: ["x"] } });
    expect(Thread.restore(loaded[0]!.thread).items[0]).toMatchObject({ kind: "message", text: "hello" });
  });

  test("two quick changes inside the debounce window become one write with the later state", async () => {
    const { live, asked, store, read } = setup(40);
    const thread = new Thread();
    live.set("t1", record("t1", thread));
    thread.notice("info", "first");
    store.schedule("t1");
    await sleep(10);
    thread.notice("info", "second");
    store.schedule("t1");
    expect(store.pending("t1")).toBe(true);
    expect(asked).toEqual([]);
    await sleep(120);
    await store.flushAll();
    expect(asked).toEqual(["t1"]);
    expect(read("t1").thread.items.map((i) => (i as { text: string }).text)).toEqual(["first", "second"]);
  });

  test("the window is not pushed back by a stream of changes", async () => {
    const { live, asked, store } = setup(40);
    live.set("t1", record("t1"));
    const until = Date.now() + 150;
    while (Date.now() < until) {
      store.schedule("t1");
      await sleep(5);
    }
    expect(asked.length).toBeGreaterThanOrEqual(2);
    await store.flushAll();
  });

  test("a session removed while a write is pending or running stays removed", async () => {
    const { dir, live, asked, store } = setup(30);
    live.set("t1", record("t1"));
    live.set("t2", record("t2"));
    await store.flush("t1");
    await store.flush("t2");

    // pending: the timer has not fired yet
    store.schedule("t1");
    await store.remove("t1");
    await sleep(80);
    expect(existsSync(path.join(dir, "t1.json"))).toBe(false);

    // running: the write was started and the removal comes right behind it
    const writing = store.flush("t2");
    const removing = store.remove("t2");
    await Promise.all([writing, removing]);
    expect(existsSync(path.join(dir, "t2.json"))).toBe(false);

    // late changes of a removed session are ignored
    const before = asked.length;
    store.schedule("t1");
    await store.flush("t2");
    await sleep(60);
    expect(asked.length).toBe(before);
    expect(readdirSync(dir)).toEqual(["index.json"]);
    expect(JSON.parse(readFileSync(path.join(dir, "index.json"), "utf8")).sessions).toEqual([]);
  });

  test("writes of one session land in the order they were asked for", async () => {
    const { live, store, read } = setup();
    const thread = new Thread();
    live.set("t1", record("t1", thread));
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) {
      thread.notice("info", `n${i}`);
      writes.push(store.flush("t1"));
    }
    await Promise.all(writes);
    expect(read("t1").thread.items).toHaveLength(20);
  });

  test("flushAll writes what is scheduled plus the ids it is given", async () => {
    const { dir, live, store } = setup(10_000);
    live.set("t1", record("t1"));
    live.set("t2", record("t2"));
    store.schedule("t1");
    await store.flushAll(["t2"]);
    expect(readdirSync(dir).sort()).toEqual(["index.json", "t1.json", "t2.json"]);
    expect(store.pending("t1")).toBe(false);
  });

  test("a session with nothing to keep is not written", async () => {
    const { dir, store } = setup();
    await store.flush("t7");
    expect(existsSync(path.join(dir, "t7.json"))).toBe(false);
  });

  test("load skips what it cannot read, with a log line, and cleans up temp files", () => {
    const dir = freshDir();
    mkdirSync(dir);
    const good = JSON.stringify(record("t2"));
    writeFileSync(path.join(dir, "t2.json"), good);
    writeFileSync(path.join(dir, "t10.json"), JSON.stringify(record("t10")));
    writeFileSync(path.join(dir, "t3.json"), good.slice(0, good.length / 2)); // half-written
    writeFileSync(path.join(dir, "t4.json"), ""); // empty
    writeFileSync(path.join(dir, "t5.json"), JSON.stringify({ ...record("t5"), version: 2 })); // from a newer maestro
    writeFileSync(path.join(dir, "t6.json"), JSON.stringify(record("t9"))); // wrong id inside
    writeFileSync(path.join(dir, "t8.json"), JSON.stringify({ version: 1, meta: { id: "t8" } })); // no agent, no thread
    writeFileSync(path.join(dir, "notes.json"), "{}");
    writeFileSync(path.join(dir, "index.json"), "{{{ broken");
    writeFileSync(path.join(dir, "t2.json.123.1.tmp"), "{\"half\":");
    mkdirSync(path.join(dir, "t11.json")); // a folder where a file should be

    const logs: string[] = [];
    const store = new ThreadStore(dir, () => undefined, { log: (l) => logs.push(l) });
    const loaded = store.load();
    expect(loaded.map((s) => s.meta.id)).toEqual(["t2", "t10"]);
    expect(logs).toHaveLength(7);
    for (const name of ["t3.json", "t4.json", "t5.json", "t6.json", "t8.json", "t11.json", "notes.json"]) {
      expect(logs.some((l) => l.includes(name))).toBe(true);
    }
    expect(logs.find((l) => l.includes("t5.json"))).toContain("unknown version 2");
    expect(existsSync(path.join(dir, "t2.json.123.1.tmp"))).toBe(false);
    expect(existsSync(path.join(dir, "t3.json"))).toBe(true); // left for the owner to look at
    // Skipped files still hold their ids.
    expect(store.highestId).toBe(11);
  });

  test("load on a folder that does not exist yet creates it", () => {
    const dir = freshDir();
    const store = new ThreadStore(dir, () => undefined, { log: () => {} });
    expect(store.load()).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    expect(store.highestId).toBe(0);
  });

  test("a write that fails is logged and does not break later writes", async () => {
    const { dir, live, logs, store, read } = setup();
    live.set("t1", record("t1"));
    mkdirSync(path.join(dir, "t1.json"), { recursive: true }); // rename onto a folder fails
    await store.flush("t1");
    expect(logs.some((l) => l.includes("could not save thread t1"))).toBe(true);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    rmSync(path.join(dir, "t1.json"), { recursive: true });
    await store.flush("t1");
    expect(read("t1").meta.id).toBe("t1");
  });
});

describe("readStored", () => {
  test("keeps the known fields and drops the rest", () => {
    const raw = JSON.parse(JSON.stringify(record("t1", new Thread(), { name: "n", parentId: "t0", custom: true, exitCode: 1, lastDataAt: 5 })));
    raw.meta.git = { repo: "/r", branch: "b", worktree: "/w", base: "main" };
    raw.meta.extra = "ignored";
    raw.meta.args = ["a", 1, null, "b"];
    const s = readStored(raw, "t1");
    expect(s.meta).toEqual({
      id: "t1", agent: "fake", command: "node", args: ["a", "b"], cwd: "/tmp", createdAt: 1,
      custom: true, name: "n", parentId: "t0", git: { repo: "/r", branch: "b", worktree: "/w", base: "main" }, lastDataAt: 5, exitCode: 1,
    });
    expect(s.acpSessionId).toBe("acp-t1");
  });

  test("refuses what is not a session file", () => {
    const ok = () => JSON.parse(JSON.stringify(record("t1")));
    expect(() => readStored(null)).toThrow();
    expect(() => readStored([])).toThrow();
    expect(() => readStored({ ...ok(), version: "1" })).toThrow("unknown version");
    expect(() => readStored({ ...ok(), meta: { ...ok().meta, id: "../x" } })).toThrow("bad session id");
    expect(() => readStored({ ...ok(), meta: { ...ok().meta, cwd: "relative" } })).toThrow("bad working folder");
    expect(() => readStored({ ...ok(), thread: [] })).toThrow("no thread");
    expect(() => readStored(ok(), "t2")).toThrow("it holds session t1");
    expect(readStored({ ...ok(), acpSessionId: 5 }).acpSessionId).toBeUndefined();
  });
});
