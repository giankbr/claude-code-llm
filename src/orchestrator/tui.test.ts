import { describe, expect, test } from "bun:test";
import { buildSidebarLines } from "./tui.ts";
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
    const text = lines.join("\n");
    expect(text).toContain("herdr"); // group header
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
    expect(lines[selLine]).toContain("▎"); // selection bar
  });

  test("shows exit state for finished sessions", () => {
    const items = [{ s: meta({ id: "t1", status: "exited", exitCode: 1 }), depth: 0 }];
    const { lines } = buildSidebarLines(items, 0);
    expect(lines.join("\n")).toContain("exited 1");
  });
});
