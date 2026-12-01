import { describe, expect, test } from "bun:test";
import { claudeSessionId, parseTranscript } from "./transcript.ts";

const line = (o: unknown) => JSON.stringify(o);

describe("parseTranscript", () => {
  test("turns user, assistant text and tool calls into items in order", () => {
    const jsonl = [
      line({ type: "user", message: { content: "fix the bug" } }),
      line({
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: "hmm" },
            { type: "text", text: "Looking." },
            { type: "tool_use", id: "a", name: "Read", input: { file_path: "src/x.ts" } },
          ],
        },
      }),
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a" }] } }),
      line({ type: "assistant", message: { content: [{ type: "text", text: "Done." }] } }),
    ].join("\n");

    expect(parseTranscript(jsonl)).toEqual([
      { kind: "user", text: "fix the bug" },
      { kind: "text", text: "Looking." },
      { kind: "tool", name: "Read", detail: "src/x.ts", status: "ok" },
      { kind: "text", text: "Done." },
    ]);
  });

  test("marks failed and unfinished tools", () => {
    const jsonl = [
      line({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "a", name: "Bash", input: { command: "exit 1" } },
            { type: "tool_use", id: "b", name: "Bash", input: { command: "sleep 9" } },
          ],
        },
      }),
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: true }] } }),
    ].join("\n");

    const items = parseTranscript(jsonl);
    expect(items.map((i) => (i.kind === "tool" ? i.status : ""))).toEqual(["error", "running"]);
  });

  test("skips sidechains, meta entries, injected text and broken lines", () => {
    const jsonl = [
      line({ type: "user", isMeta: true, message: { content: "meta" } }),
      line({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "sub" }] } }),
      line({ type: "user", message: { content: "<command-name>/clear</command-name>" } }),
      line({ type: "user", message: { content: [{ type: "text", text: "<system-reminder>x</system-reminder>" }] } }),
      '{"type":"assistant","message":{"content":[{"type":"te',
      line({ type: "user", message: { content: "real" } }),
    ].join("\n");

    expect(parseTranscript(jsonl)).toEqual([{ kind: "user", text: "real" }]);
  });
});

describe("claudeSessionId", () => {
  test("reads --session-id from a claude session only", () => {
    expect(claudeSessionId({ agent: "claude", args: ["--session-id", "abc"] })).toBe("abc");
    expect(claudeSessionId({ agent: "claude", args: [] })).toBeUndefined();
    expect(claudeSessionId({ agent: "bash", args: ["--session-id", "abc"] })).toBeUndefined();
  });
});
