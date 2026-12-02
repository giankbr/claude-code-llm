import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Event, SessionMeta } from "../protocol.ts";
import { followSession } from "./daemon.ts";
import { AgentSession } from "./session.ts";
import { TestDaemon, waitFor } from "./testing/harness.ts";

// Real daemon processes on a private state dir (see testing/harness.ts).
const running: TestDaemon[] = [];
const dirs: string[] = [];
function daemonOn(dir?: string): TestDaemon {
  if (!dir) {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-4-")));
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

describe("followSession (the daemon's stream wiring)", () => {
  test("attaches data + exit listeners and removes every one of them again", () => {
    // A real PTY session, constructed directly (no state dir touched).
    const session = new AgentSession({
      id: "t1",
      agent: "bash",
      command: process.env.SHELL || "/bin/sh",
      args: [],
      cwd: os.tmpdir(),
      cols: 80,
      rows: 24,
      env: { ...process.env, TERM: "xterm-256color" } as NodeJS.ProcessEnv,
    });
    try {
      expect(session.listenerCount("data")).toBe(0);
      expect(session.listenerCount("exit")).toBe(0);

      const seen: Event[] = [];
      const off1 = followSession(session, (m) => seen.push(m));
      const off2 = followSession(session, () => {});
      expect(session.listenerCount("data")).toBe(2);
      expect(session.listenerCount("exit")).toBe(2);

      // The forwarding works and tags the event with the session id.
      session.emit("data", "hi");
      expect(seen).toEqual([{ event: "data", sessionId: "t1", chunk: "hi" }]);

      off1();
      off2();
      // No listener is left behind when the follows go away.
      expect(session.listenerCount("data")).toBe(0);
      expect(session.listenerCount("exit")).toBe(0);
    } finally {
      session.kill("SIGKILL");
      session.dispose();
    }
  });
});

describe("pins and archive in the daemon", () => {
  test("flags are stored, un-archive on a prompt, and survive a restart (ACP)", async () => {
    const first = daemonOn();
    await first.start();
    const s = await first.spawn("fake");
    const meta = async () => (await first.meta(s.id)) as SessionMeta;

    expect((await meta()).pinned).toBeUndefined();
    expect((await meta()).archived).toBeUndefined();

    await first.request({ type: "flag", sessionId: s.id, pinned: true });
    expect((await meta()).pinned).toBe(true);

    await first.request({ type: "flag", sessionId: s.id, archived: true });
    expect((await meta()).archived).toBe(true);
    expect((await meta()).pinned).toBe(true); // one flag does not clear the other

    await first.request({ type: "flag", sessionId: s.id, pinned: false });
    expect((await meta()).pinned).toBeUndefined();
    expect((await meta()).archived).toBe(true);

    // A new message brings the thread back out of the archive.
    await first.ask(s.id, "hello");
    expect((await meta()).archived).toBeUndefined();

    // Set both, then restart: the flags come back with the dormant thread.
    await first.request({ type: "flag", sessionId: s.id, pinned: true, archived: true });
    expect(await first.shutdown()).toBe(0);

    const second = daemonOn(first.dir);
    await second.start();
    const back = await waitFor("restored thread", async () => (await second.meta(s.id)) ?? undefined);
    expect(back.pinned).toBe(true);
    expect(back.archived).toBe(true);
    expect(back.resumable).toBe(true);
  }, 30000);

  test("an unknown session cannot be flagged", async () => {
    const d = daemonOn();
    await d.start();
    await expect(d.request({ type: "flag", sessionId: "t999", pinned: true })).rejects.toThrow("No session t999");
  }, 20000);
});
