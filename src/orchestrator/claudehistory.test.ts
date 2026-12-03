import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listClaudeConversations, parseHead, parseLog, readClaudeConversation } from "./claudehistory.ts";

const ID = "11111111-2222-3333-4444-555555555555";
const line = (o: unknown) => JSON.stringify(o);
const log = [
  line({ type: "user", isMeta: true, cwd: "/work/app", timestamp: "2026-01-01T00:00:00Z", message: { content: "<system-reminder>x</system-reminder>" } }),
  line({ type: "user", cwd: "/work/app", timestamp: "2026-01-01T00:00:01Z", message: { content: "<command-name>/clear</command-name>" } }),
  line({ type: "user", cwd: "/work/app", timestamp: "2026-01-01T00:00:02Z", message: { content: "fix the\nlogin bug" } }),
  line({ type: "assistant", timestamp: "2026-01-01T00:00:03Z", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use", id: "a", name: "Read", input: { file_path: "src/login.ts" } }, { type: "tool_use", id: "b", name: "Bash", input: { command: "bun test" } }] } }),
  line({ type: "user", timestamp: "2026-01-01T00:00:04Z", message: { content: [{ type: "tool_result", tool_use_id: "a" }] } }),
  line({ type: "assistant", isSidechain: true, timestamp: "2026-01-01T00:00:05Z", message: { content: [{ type: "text", text: "from a subagent" }] } }),
  line({ type: "assistant", timestamp: "2026-01-01T00:00:06Z", message: { content: [{ type: "text", text: "Done." }] } }),
  "{ a cut-off line",
];

describe("parseLog", () => {
  test("keeps what the user typed, the agent's text and its tools", () => {
    const p = parseLog(log);
    expect(p.cwd).toBe("/work/app");
    expect(p.title).toBe("fix the login bug");
    expect(p.items.map((i) => (i.kind === "message" ? `${i.role}:${i.text}` : i.kind === "tool" ? `tool:${i.title}:${i.toolKind}:${i.status}:${i.detail}` : i.kind))).toEqual([
      "user:fix the\nlogin bug",
      "agent:Looking.",
      "tool:Read:read:completed:src/login.ts",
      "tool:Bash:execute:failed:bun test", // no result in the log
      "agent:Done.",
    ]);
    expect(p.firstAt).toBe(Date.parse("2026-01-01T00:00:01Z")); // the injected first line does not count
    expect(p.lastAt).toBe(Date.parse("2026-01-01T00:00:06Z"));
    expect(new Set(p.items.map((i) => i.id)).size).toBe(p.items.length);
    expect(p.dropped).toBe(0);
  });

  test("keeps only the last items of a long log", () => {
    const p = parseLog(log, 2);
    expect(p.items.map((i) => i.kind)).toEqual(["tool", "message"]);
    expect(p.dropped).toBe(3);
  });
});

test("parseHead finds the folder and the first real user message", () => {
  expect(parseHead(log.join("\n"))).toEqual({ cwd: "/work/app", title: "fix the login bug" });
  expect(parseHead("")).toEqual({ cwd: "", title: "" });
});

describe("the logs on disk", () => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "podyum-hist-")));
  const dir = path.join(home, ".claude", "projects", "-work-app");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${ID}.jsonl`), log.join("\n"));
  writeFileSync(path.join(dir, "22222222-2222-3333-4444-555555555555.jsonl"), line({ type: "user", isMeta: true, cwd: "/work/app", message: { content: "x" } })); // nothing typed
  writeFileSync(path.join(dir, "notes.jsonl"), log.join("\n")); // not a session id

  test("lists conversations the user took part in", async () => {
    const list = await listClaudeConversations(80, home);
    expect(list.map((c) => [c.sessionId, c.cwd, c.title])).toEqual([[ID, "/work/app", "fix the login bug"]]);
    expect(list[0]!.size).toBeGreaterThan(0);
  });

  test("reads one by id and refuses anything that is not an id", async () => {
    expect((await readClaudeConversation(ID, home))?.items.length).toBe(5);
    expect(await readClaudeConversation("33333333-2222-3333-4444-555555555555", home)).toBeUndefined();
    expect(await readClaudeConversation("../../etc/passwd", home)).toBeUndefined();
  });
});
