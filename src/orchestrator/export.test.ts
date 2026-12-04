import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { exportName, saveExport, threadMarkdown } from "./export.ts";
import type { ThreadItem } from "./protocol.ts";

const base = { rev: 1, ts: 0 };
const items: ThreadItem[] = [
  { ...base, id: "1", kind: "message", role: "user", text: "fix the bug", streaming: false },
  { ...base, id: "2", kind: "message", role: "thought", text: "hidden", streaming: false },
  { ...base, id: "3", kind: "tool", title: "Edit a.ts", toolKind: "edit", status: "completed", detail: "", content: [{ type: "diff", path: "/p/a.ts", oldText: "x", newText: "y" }] },
  { ...base, id: "4", kind: "tool", title: "Run", toolKind: "execute", status: "failed", detail: "", content: [{ type: "text", text: "has ``` fence" }] },
  { ...base, id: "5", kind: "permission", title: "Run rm", options: [{ optionId: "a", name: "Allow", kind: "allow_once" }], resolved: "a" },
  { ...base, id: "6", kind: "message", role: "agent", text: "done", streaming: false },
];

describe("thread export", () => {
  test("markdown keeps messages, tools, diffs and answers, drops thoughts", () => {
    const md = threadMarkdown({ id: "t1", agent: "claude", cwd: "/p", title: "Bug" }, items, new Date("2026-12-04T10:00:00Z"));
    expect(md.startsWith("# Bug\n")).toBe(true);
    expect(md).toContain("## You\n\nfix the bug");
    expect(md).not.toContain("hidden");
    expect(md).toContain("```diff\n- x\n+ y\n```");
    expect(md).toContain("**Run** (failed)");
    expect(md).toContain("````\nhas ``` fence\n````");
    expect(md).toContain("> Permission: Run rm (Allow)");
    expect(md).toContain("## Agent\n\ndone");
  });
  test("file names are slugs and never overwrite", () => {
    expect(exportName({ id: "t1", title: "Fix: the Bug!" })).toBe("podyum-fix-the-bug-t1.md");
    const dir = mkdtempSync(path.join(os.tmpdir(), "podyum-export-"));
    try {
      const a = saveExport("x.md", "one", dir);
      const b = saveExport("x.md", "two", dir);
      expect(path.basename(b)).toBe("x-2.md");
      expect(readFileSync(a, "utf8")).toBe("one");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
