import { describe, expect, test } from "bun:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { ThreadItem } from "../protocol.ts";
import { DIFF_CAP, diffStat, TEXT_CAP, Thread } from "./thread.ts";

type Item<K extends ThreadItem["kind"]> = Extract<ThreadItem, { kind: K }>;

const agent = (text: string, messageId?: string): SessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
  ...(messageId ? { messageId } : {}),
});
const thought = (text: string): SessionUpdate => ({
  sessionUpdate: "agent_thought_chunk",
  content: { type: "text", text },
});
const messages = (t: Thread) => t.items.filter((i): i is Item<"message"> => i.kind === "message");
const only = <K extends ThreadItem["kind"]>(t: Thread, kind: K) =>
  t.items.filter((i): i is Item<K> => i.kind === kind);

describe("message chunks", () => {
  test("consecutive chunks of one role merge into one streaming message", () => {
    const t = new Thread();
    t.apply(agent("Hel"));
    t.apply(agent("lo"));
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ kind: "message", role: "agent", text: "Hello", streaming: true, rev: 2 });
    expect(t.rev).toBe(2);
  });

  test("another role starts a new message and ends the previous one", () => {
    const t = new Thread();
    t.apply(thought("hmm"));
    t.apply(agent("answer"));
    const [a, b] = messages(t);
    expect(a).toMatchObject({ role: "thought", text: "hmm", streaming: false });
    expect(b).toMatchObject({ role: "agent", text: "answer", streaming: true });
  });

  test("another item kind ends the message; later chunks start a new one", () => {
    const t = new Thread();
    t.apply(agent("before"));
    t.apply({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read" });
    t.apply(agent("after"));
    expect(t.items.map((i) => i.kind)).toEqual(["message", "tool", "message"]);
    expect(messages(t).map((m) => [m.text, m.streaming])).toEqual([
      ["before", false],
      ["after", true],
    ]);
  });

  test("messageId is the item id and groups chunks even when interleaved", () => {
    const t = new Thread();
    t.apply(agent("a", "m1"));
    t.apply(agent("x", "m2"));
    t.apply(agent("b", "m1"));
    expect(messages(t).map((m) => [m.id, m.text, m.streaming])).toEqual([
      ["m1", "ab", true],
      ["m2", "x", false],
    ]);
  });

  test("the prompt is added as a user message and an echo during the turn is dropped", () => {
    const t = new Thread();
    t.startTurn("do it");
    t.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "do it" } });
    expect(messages(t)).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ kind: "message", role: "user", text: "do it", streaming: false });
    expect(t.activeTurn).toBe(true);
  });

  test("streaming ends with the turn", () => {
    const t = new Thread();
    t.startTurn("hi");
    t.apply(agent("yo"));
    t.endTurn("end_turn");
    expect(messages(t).every((m) => !m.streaming)).toBe(true);
    expect(t.activeTurn).toBe(false);
    expect(only(t, "notice")).toHaveLength(0);
  });
});

describe("tools", () => {
  test("tool_call creates an item keyed by toolCallId; updates change it in place", () => {
    const t = new Thread();
    t.apply({
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "Edit a.ts",
      kind: "edit",
      locations: [{ path: "/repo/a.ts" }],
    });
    expect(t.items[0]).toMatchObject({
      id: "c1",
      kind: "tool",
      title: "Edit a.ts",
      toolKind: "edit",
      status: "pending",
      detail: "/repo/a.ts",
      content: [],
    });
    const created = t.items[0]!.rev;
    t.apply({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "completed",
      content: [
        { type: "diff", path: "/repo/a.ts", oldText: "a\nb\nc\n", newText: "a\nB\nc\nd\n" },
        { type: "content", content: { type: "text", text: "ok" } },
      ],
    });
    expect(t.items).toHaveLength(1);
    const tool = t.items[0] as Item<"tool">;
    expect(tool.status).toBe("completed");
    expect(tool.title).toBe("Edit a.ts");
    expect(tool.rev).toBeGreaterThan(created);
    expect(tool.diffStat).toEqual({ added: 2, removed: 1 });
    expect(tool.content).toEqual([
      { type: "diff", path: "/repo/a.ts", oldText: "a\nb\nc\n", newText: "a\nB\nc\nd\n" },
      { type: "text", text: "ok" },
    ]);
  });

  test("detail falls back to the command; an update for an unknown id creates the item", () => {
    const t = new Thread();
    t.apply({
      sessionUpdate: "tool_call_update",
      toolCallId: "c9",
      title: "Run tests",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "bun test\n--watch" },
    });
    expect(t.items[0]).toMatchObject({ id: "c9", kind: "tool", status: "in_progress", detail: "bun test", toolKind: "execute" });
  });

  test("text content is capped at 20,000 chars with an ellipsis, diff sides at 100,000", () => {
    const t = new Thread();
    t.apply({
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "Big",
      content: [
        { type: "content", content: { type: "text", text: "x".repeat(TEXT_CAP + 500) } },
        { type: "content", content: { type: "text", text: "y".repeat(TEXT_CAP) } },
        { type: "diff", path: "/f", oldText: null, newText: "z".repeat(DIFF_CAP + 7) },
      ],
    });
    const [big, exact, diff] = (t.items[0] as Item<"tool">).content;
    expect(big).toMatchObject({ type: "text" });
    expect((big as { text: string }).text).toHaveLength(TEXT_CAP);
    expect((big as { text: string }).text.endsWith("…")).toBe(true);
    expect((exact as { text: string }).text).toBe("y".repeat(TEXT_CAP));
    expect(diff).toMatchObject({ type: "diff", oldText: "" });
    expect((diff as { newText: string }).newText).toHaveLength(DIFF_CAP);
  });

  test("diffStat counts changed lines", () => {
    expect(diffStat("", "a\nb\n")).toEqual({ added: 2, removed: 0 });
    expect(diffStat("a\nb\n", "")).toEqual({ added: 0, removed: 2 });
    expect(diffStat("a\nb\nc", "a\nc")).toEqual({ added: 0, removed: 1 });
    expect(diffStat("same\n", "same\n")).toEqual({ added: 0, removed: 0 });
    expect(diffStat("a\nb\nc\nd\n", "a\nx\nc\ny\nd\n")).toEqual({ added: 2, removed: 1 });
  });
});

describe("plan", () => {
  test("a plan is one item per turn, replaced in place", () => {
    const t = new Thread();
    t.startTurn("go");
    t.apply({ sessionUpdate: "plan", entries: [{ content: "A", priority: "high", status: "pending" }] });
    t.apply({ sessionUpdate: "plan", entries: [{ content: "A", priority: "high", status: "completed" }] });
    expect(only(t, "plan")).toHaveLength(1);
    expect(only(t, "plan")[0]!.entries).toEqual([{ content: "A", priority: "high", status: "completed" }]);
    t.endTurn("end_turn");
    t.startTurn("again");
    t.apply({ sessionUpdate: "plan", entries: [] });
    expect(only(t, "plan")).toHaveLength(2);
  });
});

describe("permissions", () => {
  const request = {
    toolCall: { toolCallId: "c1", title: "Run rm" },
    options: [
      { optionId: "yes", name: "Allow", kind: "allow_once" as const },
      { optionId: "no", name: "Reject", kind: "reject_once" as const },
    ],
  };

  test("a request adds a permission item pointing at its tool; an answer resolves it", () => {
    const t = new Thread();
    t.apply({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Run rm", kind: "execute" });
    const id = t.addPermission(request);
    const perm = t.get(id) as Item<"permission">;
    expect(perm).toMatchObject({ kind: "permission", title: "Run rm", toolId: "c1" });
    expect(perm.options.map((o) => o.optionId)).toEqual(["yes", "no"]);
    expect(perm.resolved).toBeUndefined();
    expect(t.hasPendingPermission()).toBe(true);

    expect(t.resolvePermission(id, "maybe")).toBe(false);
    const before = t.rev;
    expect(t.resolvePermission(id, "yes")).toBe(true);
    expect(perm.resolved).toBe("yes");
    expect(perm.rev).toBe(before + 1);
    expect(t.hasPendingPermission()).toBe(false);
    expect(t.resolvePermission(id, "no")).toBe(false);
    expect(perm.resolved).toBe("yes");
  });

  test("a request for a tool not seen yet creates the tool item", () => {
    const t = new Thread();
    const id = t.addPermission(request);
    expect(t.items.map((i) => i.kind)).toEqual(["tool", "permission"]);
    expect((t.get(id) as Item<"permission">).toolId).toBe("c1");
  });

  test("answering null, cancelling the turn and closing the session all give 'cancelled'", () => {
    const t = new Thread();
    t.startTurn("go");
    const a = t.addPermission(request);
    expect(t.resolvePermission(a, null)).toBe(true);
    expect((t.get(a) as Item<"permission">).resolved).toBe("cancelled");

    const b = t.addPermission({ ...request, toolCall: { toolCallId: "c2", title: "Other" } });
    t.endTurn("cancelled");
    expect((t.get(b) as Item<"permission">).resolved).toBe("cancelled");
    expect((t.get("c2") as Item<"tool">).status).toBe("failed");

    const c = t.addPermission({ ...request, toolCall: { toolCallId: "c3", title: "Third" } });
    t.close("agent crashed");
    expect((t.get(c) as Item<"permission">).resolved).toBe("cancelled");
    expect(t.error).toBe("agent crashed");
    expect(t.items.at(-1)).toMatchObject({ kind: "notice", level: "error", text: "agent crashed" });
  });
});

describe("stop reasons", () => {
  const last = (reason: string) => {
    const t = new Thread();
    t.startTurn("go");
    t.endTurn(reason);
    return { t, item: t.items.at(-1)! };
  };

  test("end_turn adds nothing", () => {
    expect(last("end_turn").item.kind).toBe("message");
  });
  test("cancelled is an info notice", () => {
    expect(last("cancelled").item).toMatchObject({ kind: "notice", level: "info", text: "Stopped." });
  });
  test("refusal, max_tokens and max_turn_requests are error notices", () => {
    for (const reason of ["refusal", "max_tokens", "max_turn_requests"]) {
      const { t, item } = last(reason);
      expect(item).toMatchObject({ kind: "notice", level: "error" });
      expect((item as Item<"notice">).text.length).toBeGreaterThan(10);
      expect(t.activeTurn).toBe(false);
    }
  });
  test("a failed prompt is an error notice and the session stays usable", () => {
    const t = new Thread();
    t.startTurn("go");
    t.failTurn("model overloaded");
    expect(t.items.at(-1)).toMatchObject({ kind: "notice", level: "error", text: "model overloaded" });
    expect(t.activeTurn).toBe(false);
    expect(t.error).toBeUndefined();
  });
});

describe("rev and since", () => {
  test("snapshot(since) returns only items appended or changed after that rev", () => {
    const t = new Thread();
    t.startTurn("go"); // rev 1
    t.apply({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read" }); // rev 2
    t.apply(agent("hi")); // rev 3
    const seen = t.snapshot();
    expect(seen.rev).toBe(3);
    expect(seen.items.map((i) => i.id)).toHaveLength(3);
    expect(t.snapshot(3).items).toEqual([]);

    t.apply({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" }); // rev 4
    const next = t.snapshot(seen.rev);
    expect(next.rev).toBe(4);
    expect(next.items.map((i) => [i.id, i.rev])).toEqual([["c1", 4]]);
    // Order in the full list is still append order.
    expect(t.snapshot(0).items.map((i) => i.kind)).toEqual(["message", "tool", "message"]);
    // Every rev is unique and at most the session rev.
    const revs = t.items.map((i) => i.rev);
    expect(new Set(revs).size).toBe(revs.length);
    expect(Math.max(...revs)).toBe(t.rev);
  });
});

describe("state", () => {
  test("select options are kept (groups flattened), boolean options dropped", () => {
    const t = new Thread();
    t.setConfigOptions([
      {
        type: "select",
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "a",
        options: [
          { group: "g1", name: "Group", options: [{ value: "a", name: "A" }] },
          { group: "g2", name: "Other", options: [{ value: "b", name: "B", description: "big" }] },
        ],
      },
      { type: "boolean", id: "flag", name: "Flag", currentValue: true },
    ]);
    expect(t.state().configOptions).toEqual([
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "a",
        options: [
          { value: "a", name: "A" },
          { value: "b", name: "B", description: "big" },
        ],
      },
    ]);
  });

  test("a legacy mode list becomes the 'mode' option unless the agent has one in that category", () => {
    const t = new Thread();
    t.setModes({ currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "code", name: "Code" }] });
    expect(t.usesLegacyMode()).toBe(true);
    expect(t.state().configOptions).toEqual([
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        currentValue: "ask",
        options: [
          { value: "ask", name: "Ask" },
          { value: "code", name: "Code" },
        ],
      },
    ]);
    t.apply({ sessionUpdate: "current_mode_update", currentModeId: "code" });
    expect(t.state().configOptions[0]!.currentValue).toBe("code");

    t.apply({
      sessionUpdate: "config_option_update",
      configOptions: [
        { type: "select", id: "permission", name: "Permissions", category: "mode", currentValue: "x", options: [{ value: "x", name: "X" }] },
      ],
    });
    expect(t.usesLegacyMode()).toBe(false);
    expect(t.state().configOptions.map((o) => o.id)).toEqual(["permission"]);
  });

  test("usage, title and agent notices", () => {
    const t = new Thread();
    t.apply({ sessionUpdate: "usage_update", used: 10, size: 100 });
    t.apply({ sessionUpdate: "session_info_update", title: "Fix the bug" });
    t.apply({ sessionUpdate: "notice", severity: "warning", title: "Slow", description: "rate limited" });
    t.apply({ sessionUpdate: "available_commands_update", availableCommands: [] });
    expect(t.state().usage).toEqual({ used: 10, size: 100 });
    expect(t.title).toBe("Fix the bug");
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ kind: "notice", level: "info", text: "Slow: rate limited" });
  });
});
