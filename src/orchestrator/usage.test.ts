import { expect, test } from "bun:test";
import { parseUsageLine, summarise } from "./usage.ts";

const line = (id: string, ts: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: "r" + id, cwd: "/home/u/app", message: { id, model: "claude-x", usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 } }, ...extra });

test("a usage line is an assistant message with usage and a time", () => {
  expect(parseUsageLine(line("a", "2026-01-10T10:00:00Z"))?.tokens).toEqual({ input: 10, output: 5, cacheWrite: 100, cacheRead: 1000, messages: 1 });
  expect(parseUsageLine(JSON.stringify({ type: "user", message: { usage: {} } }))).toBeUndefined();
  expect(parseUsageLine("not json \"usage\" \"assistant\"")).toBeUndefined();
  expect(parseUsageLine(line("a", "nope"))).toBeUndefined();
});

test("usage is summed once per message, inside the windows", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  const lines = [
    line("a", "2026-01-10T11:00:00Z"),
    line("a", "2026-01-10T11:00:01Z"), // the same message, written again
    line("b", "2026-01-10T02:00:00Z", { cwd: "/home/u/other" }),
    line("c", "2026-01-06T02:00:00Z"),
    line("d", "2025-12-20T02:00:00Z"), // older than a week
  ].map((l) => parseUsageLine(l)!);
  const r = summarise(lines, now, "/home/u");
  expect(r.last5h.messages).toBe(1);
  expect(r.week.messages).toBe(3);
  expect(r.week.cacheRead).toBe(3000);
  expect(r.models).toEqual([{ model: "claude-x", input: 30, output: 15, cacheWrite: 300, cacheRead: 3000, messages: 3 }]);
  expect(r.folders.map((f) => f.folder)).toEqual(["~/app", "~/other"]);
  expect(r.days).toHaveLength(7);
});
