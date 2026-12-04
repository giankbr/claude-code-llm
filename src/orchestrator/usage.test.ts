import { describe, expect, test } from "bun:test";
import { codexLimits, codexParser, geminiParser, opencodeRow, parseUsageLine, summarise } from "./usage.ts";

const line = (id: string, ts: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "assistant", timestamp: ts, requestId: "r" + id, cwd: "/home/u/app", message: { id, model: "claude-x", usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 } }, ...extra });

test("a usage line is an assistant message with usage and a time", () => {
  expect(parseUsageLine(line("a", "2026-01-10T10:00:00Z"))?.tokens).toEqual({ input: 10, output: 5, cacheWrite: 100, cacheRead: 1000, messages: 1 });
  expect(parseUsageLine(JSON.stringify({ type: "user", message: { usage: {} } }))).toBeUndefined();
  expect(parseUsageLine("not json \"usage\" \"assistant\"")).toBeUndefined();
  expect(parseUsageLine(line("a", "nope"))).toBeUndefined();
});

test.skipIf(process.platform === "win32")("usage is summed once per message, inside the windows", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  const lines = [
    line("a", "2026-01-10T11:00:00Z"),
    line("a", "2026-01-10T11:00:01Z"),
    line("b", "2026-01-10T02:00:00Z", { cwd: "/home/u/other" }),
    line("c", "2026-01-06T02:00:00Z"),
    line("d", "2025-12-20T02:00:00Z"),
  ].map((l) => parseUsageLine(l)!);
  const r = summarise(lines, now, "/home/u");
  expect(r.last5h.messages).toBe(1);
  expect(r.week.messages).toBe(3);
  expect(r.week.cacheRead).toBe(3000);
  expect(r.models).toEqual([{ model: "claude-x", input: 30, output: 15, cacheWrite: 300, cacheRead: 3000, messages: 3 }]);
  expect(r.folders.map((f) => f.folder)).toEqual(["~/app", "~/other"]);
  expect(r.days).toHaveLength(7);
});

describe("other agents", () => {
  test("codex token counts use the model of the turn and split cached input", () => {
    const parse = codexParser("/x.jsonl");
    expect(parse(JSON.stringify({ type: "turn_context", payload: { model: "gpt-5", cwd: "/p" } }))).toBeUndefined();
    const u = parse(JSON.stringify({ timestamp: "2026-12-01T10:00:00Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 5, reasoning_output_tokens: 3 } } } }));
    expect(u).toMatchObject({ agent: "codex", model: "gpt-5", folder: "/p", tokens: { input: 40, output: 8, cacheRead: 60, messages: 1 } });
  });
  test("codex rate limits become plan limits", () => {
    const line = JSON.stringify({ payload: { type: "token_count", rate_limits: { primary: { used_percent: 12.4, window_minutes: 300 }, secondary: { used_percent: 40, window_minutes: 10080 } } } });
    expect(codexLimits(line)).toEqual([{ label: "5 hours", used: 12 }, { label: "Week", used: 40 }]);
  });
  test("gemini and opencode replies", () => {
    const g = geminiParser("/f", "/p")(JSON.stringify({ id: "a", type: "gemini", timestamp: "2026-12-01T10:00:00Z", model: "gemini-3-pro", tokens: { input: 50, output: 7, cached: 20, thoughts: 2 } }));
    expect(g).toMatchObject({ agent: "gemini", folder: "/p", tokens: { input: 30, output: 9, cacheRead: 20 } });
    const o = opencodeRow("m1", JSON.stringify({ role: "assistant", modelID: "m", path: { cwd: "/q" }, time: { created: 5 }, tokens: { input: 3, output: 4, reasoning: 1, cache: { write: 2, read: 9 } } }));
    expect(o).toMatchObject({ agent: "opencode", ts: 5, tokens: { input: 3, output: 5, cacheWrite: 2, cacheRead: 9 } });
    expect(opencodeRow("m2", JSON.stringify({ role: "user" }))).toBeUndefined();
  });
});
