import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpSession, type TurnEnd } from "./acp-session.ts";
import { FAKE, waitFor } from "./testing/harness.ts";

// The session with a spy in place of the workspace module's takeCheckpoint.
const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-cp-")));
type Call = { cwd: string; sessionId: string; turn: number; label: string; itemsThen: number; activeThen: boolean };

const open: AcpSession[] = [];
function start(checkpoint: (call: Call) => Promise<void>, extra: Partial<ConstructorParameters<typeof AcpSession>[0]> = {}) {
  const calls: Call[] = [];
  const s: AcpSession = new AcpSession({
    id: "t7",
    agent: "fake",
    command: "node",
    args: [FAKE],
    cwd: tmp,
    env: { ...process.env },
    checkpoint: (cwd, sessionId, turn, label) => {
      const call = { cwd, sessionId, turn, label, itemsThen: s.thread.items.filter((i) => i.kind === "message" && i.role === "agent").length, activeThen: s.thread.activeTurn };
      calls.push(call);
      return checkpoint(call);
    },
    ...extra,
  });
  open.push(s);
  return { s, calls };
}
const ready = (s: AcpSession) => waitFor("session ready", () => s.status === "running");
const idle = (s: AcpSession) => waitFor("turn end", () => !s.thread.activeTurn && s.thread.queue.length === 0);
const agentTexts = (s: AcpSession) => s.thread.items.flatMap((i) => (i.kind === "message" && i.role === "agent" ? [i.text] : []));

afterEach(async () => {
  for (const s of open.splice(0)) {
    s.kill("SIGKILL");
    await waitFor("exit", () => s.status === "exited");
  }
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("a checkpoint at the start of every turn", () => {
  test("once per turn, before the prompt is sent, with the folder, the session, the turn number and the start of the message", async () => {
    const { s, calls } = start(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    await ready(s);
    expect(calls).toEqual([]);

    const long = `first   line\n second line ${"x".repeat(300)}`;
    expect(s.prompt(long)).toEqual({ queued: false });
    // The turn counts as running at once, the user's message is there, and the agent has not heard of it yet.
    expect(s.thread.activeTurn).toBe(true);
    expect(s.prompt("two")).toEqual({ queued: true });
    expect(s.prompt("three")).toEqual({ queued: true });
    await idle(s);

    expect(calls.map((c) => [c.cwd, c.sessionId, c.turn])).toEqual([[tmp, "t7", 1], [tmp, "t7", 2], [tmp, "t7", 3]]);
    expect(calls[0]!.label).toBe(`first line second line ${"x".repeat(96)}…`);
    expect(calls[0]!.label.length).toBe(120);
    expect(calls.map((c) => c.label).slice(1)).toEqual(["two", "three"]);
    // Each was taken before its own turn produced anything: 0, 1, 2 answers existed.
    expect(calls.map((c) => c.itemsThen)).toEqual([0, 1, 2]);
    expect(calls.every((c) => c.activeThen)).toBe(true);
    expect(agentTexts(s)).toEqual([`echo: ${long}`, "echo: two", "echo: three"]);

    // A stop, a refusal and a failed prompt are turns too.
    s.prompt("refuse");
    await idle(s);
    s.prompt("fail");
    await idle(s);
    s.prompt("after");
    await idle(s);
    expect(calls.map((c) => c.turn)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("the working folder is the session's worktree when it has one", async () => {
    const worktree = path.join(tmp, "wt");
    mkdirSync(worktree);
    const { s, calls } = start(async () => {}, { git: { repo: tmp, branch: "b", worktree, base: "main" } });
    await ready(s);
    s.prompt("hi");
    await idle(s);
    expect(calls.map((c) => c.cwd)).toEqual([worktree]);
  });

  test("a checkpoint that fails, throws or never finishes does not fail or hold the turn", async () => {
    let mode: "reject" | "throw" | "hang" = "reject";
    const { s, calls } = start(
      () => {
        if (mode === "throw") throw new Error("boom");
        if (mode === "reject") return Promise.reject(new Error("git is broken"));
        return new Promise<void>(() => {});
      },
      { checkpointTimeoutMs: 150 }
    );
    await ready(s);
    for (mode of ["reject", "throw", "hang"] as const) {
      const at = Date.now();
      s.prompt(`say ${mode}`);
      await idle(s);
      expect(agentTexts(s).at(-1)).toBe(`echo: say ${mode}`);
      const took = Date.now() - at;
      if (mode === "hang") expect(took).toBeGreaterThanOrEqual(140);
      expect(took).toBeLessThan(3000);
    }
    expect(calls).toHaveLength(3);
    expect(s.thread.items.some((i) => i.kind === "notice")).toBe(false);
    expect(s.thread.error).toBeUndefined();
  });

  test("the default limit is about 5 seconds", async () => {
    const { s } = start(() => new Promise<void>(() => {}));
    await ready(s);
    const at = Date.now();
    s.prompt("patience");
    await waitFor("answer", () => agentTexts(s).length === 1, 9000);
    expect(Date.now() - at).toBeGreaterThanOrEqual(4900);
    expect(Date.now() - at).toBeLessThan(7500);
  }, 15000);

  test("a stop while the checkpoint is taken: the prompt is never sent, and the turn ends as stopped", async () => {
    let release = () => {};
    const { s, calls } = start(() => new Promise<void>((r) => (release = r)), { checkpointTimeoutMs: 60_000 });
    await ready(s);
    const ends: TurnEnd[] = [];
    s.on("turn", (end: TurnEnd) => ends.push(end));
    s.prompt("never sent");
    s.prompt("queued behind");
    await waitFor("checkpoint started", () => calls.length === 1);
    s.cancel();
    expect(s.thread.activeTurn).toBe(true); // until the checkpoint lets go
    release();
    await idle(s);
    expect(ends).toEqual([{ ms: expect.any(Number), outcome: "cancelled", idle: true }]);
    expect(agentTexts(s)).toEqual([]);
    expect(s.thread.items.at(-1)).toMatchObject({ kind: "notice", text: "Stopped." });
    expect(s.thread.queue).toEqual([]);
    // The session is fine afterwards.
    release = () => {};
    s.prompt("next");
    await waitFor("second checkpoint", () => calls.length === 2);
    release();
    await idle(s);
    expect(agentTexts(s)).toEqual(["echo: next"]);
    expect(calls.map((c) => c.turn)).toEqual([1, 2]);
  });

  test("the agent ends while the checkpoint is taken: nothing is sent to the dead process", async () => {
    let release = () => {};
    const { s } = start(() => new Promise<void>((r) => (release = r)), { checkpointTimeoutMs: 60_000 });
    await ready(s);
    s.prompt("lost");
    s.kill("SIGKILL");
    await waitFor("exit", () => s.status === "exited");
    expect(s.thread.activeTurn).toBe(false);
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(s.thread.activeTurn).toBe(false);
    expect(agentTexts(s)).toEqual([]);
  });

  test("without a checkpoint hook a turn starts as before, and reports how it ended", async () => {
    const s = new AcpSession({ id: "t8", agent: "fake", command: "node", args: [FAKE], cwd: tmp, env: { ...process.env } });
    open.push(s);
    await ready(s);
    const ends: TurnEnd[] = [];
    s.on("turn", (end: TurnEnd) => ends.push(end));
    s.prompt("slow");
    s.prompt("b");
    await idle(s);
    await waitFor("both ends", () => ends.length === 2);
    expect(ends[0]).toMatchObject({ outcome: "ended", idle: false });
    expect(ends[0]!.ms).toBeGreaterThanOrEqual(250);
    expect(ends[1]).toMatchObject({ outcome: "ended", idle: true });
    s.prompt("fail");
    await waitFor("third end", () => ends.length === 3);
    expect(ends[2]).toMatchObject({ outcome: "failed", idle: true });
  });
});
