import { describe, expect, test } from "bun:test";
import { buildSidebarLines, renderThread } from "./tui.ts";

const plain = (t: string) => t.replace(/\{open\}/g, "\u0001").replace(/\{close\}/g, "\u0002").replace(/\{[^{}]*\}/g, "").replace(/\u0001/g, "{").replace(/\u0002/g, "}");
import type { SessionMeta } from "./protocol.ts";

function meta(p: Partial<SessionMeta> & { id: string }): SessionMeta {
  return {
    agent: "bash",
    command: "bash",
    args: [],
    cwd: "/repo",
    status: "running",
    createdAt: Date.now(),
    transport: "pty",
    ...p,
  };
}

describe("buildSidebarLines", () => {
  test("groups by repo and renders two lines per session", () => {
    const items = [
      { s: meta({ id: "t1", name: "boss", agentState: "working", cwd: "/a/herdr" }), depth: 0 },
      { s: meta({ id: "t2", name: "rev", agentState: "idle", cwd: "/a/herdr" }), depth: 1 },
    ];
    const { lines } = buildSidebarLines(items, 0);
    const text = plain(lines.join("\n"));
    expect(text).toContain("HERDR");
    expect(text).toContain("boss");
    expect(text).toContain("working · bash");
    expect(text).toContain("idle · bash");
  });

  test("marks the selected row and reports its line", () => {
    const items = [
      { s: meta({ id: "t1", name: "a" }), depth: 0 },
      { s: meta({ id: "t2", name: "b" }), depth: 0 },
    ];
    const { lines, selLine } = buildSidebarLines(items, 1);
    expect(lines[selLine]).toContain("b");
    expect(lines[selLine]).toContain("▎");
  });

  test("shows exit state for finished sessions", () => {
    const items = [{ s: meta({ id: "t1", status: "exited", exitCode: 1 }), depth: 0 }];
    const { lines } = buildSidebarLines(items, 0);
    expect(plain(lines.join("\n"))).toContain("exited 1");
  });
});

describe("renderThread", () => {
  test("messages, tools, an open question with numbered answers, and notices", () => {
    const text = plain(renderThread([
      { id: "1", rev: 1, ts: 1, kind: "message", role: "user", text: "fix the {navbar}", streaming: false },
      { id: "2", rev: 1, ts: 2, kind: "tool", title: "npm test", toolKind: "execute", status: "completed", detail: "", content: [] },
      { id: "3", rev: 1, ts: 3, kind: "message", role: "agent", text: "Done.", streaming: false },
      { id: "4", rev: 1, ts: 4, kind: "permission", title: "rm -rf dist", options: [{ optionId: "a", name: "Allow", kind: "allow_once" }, { optionId: "r", name: "Reject", kind: "reject_once" }] },
      { id: "5", rev: 1, ts: 5, kind: "notice", level: "error", text: "Out of tokens" },
    ] as never, 80));
    expect(text).toContain("› fix the {navbar}");
    expect(text).toContain("⏺ npm test");
    expect(text).toContain("Done.");
    expect(text).toContain("1 Allow   2 Reject");
    expect(text).toContain("· Out of tokens");
  });
});
