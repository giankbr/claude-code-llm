import { describe, expect, test } from "bun:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { ThreadItem } from "../protocol.ts";
import { COMMANDS_MAX, DIFF_CAP, diffStat, QUEUE_MAX, RESTORE_REV_JUMP, TEXT_CAP, Thread } from "./thread.ts";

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
    t.startTurn("go");
    t.apply({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Read" });
    t.apply(agent("hi"));
    const seen = t.snapshot();
    expect(seen.rev).toBe(3);
    expect(seen.items.map((i) => i.id)).toHaveLength(3);
    expect(t.snapshot(3).items).toEqual([]);

    t.apply({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
    const next = t.snapshot(seen.rev);
    expect(next.rev).toBe(4);
    expect(next.items.map((i) => [i.id, i.rev])).toEqual([["c1", 4]]);
    expect(t.snapshot(0).items.map((i) => i.kind)).toEqual(["message", "tool", "message"]);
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

describe("queue", () => {
  test("messages wait oldest first, and every change of the queue is a new rev", () => {
    const t = new Thread();
    const a = t.enqueue("one");
    const rev = t.rev;
    const b = t.enqueue("two", ["src/a.ts"]);
    expect(t.rev).toBeGreaterThan(rev);
    expect(t.state().queued).toEqual([
      { id: a, text: "one" },
      { id: b, text: "two" },
    ]);
    expect(t.items).toHaveLength(0);

    const before = t.rev;
    expect(t.unqueue("nope")).toBe(false);
    expect(t.rev).toBe(before);
    expect(t.unqueue(a)).toBe(true);
    expect(t.rev).toBe(before + 1);
    expect(t.dequeue()).toEqual({ id: b, text: "two", files: ["src/a.ts"] });
    expect(t.rev).toBe(before + 2);
    expect(t.dequeue()).toBeUndefined();
    expect(t.rev).toBe(before + 2);
    expect(t.state().queued).toEqual([]);
  });

  test("at most 20 messages", () => {
    const t = new Thread();
    for (let i = 0; i < QUEUE_MAX; i++) t.enqueue(`m${i}`);
    expect(() => t.enqueue("one too many")).toThrow("The queue is full");
    expect(t.state().queued).toHaveLength(20);
    t.clearQueue();
    expect(t.state().queued).toEqual([]);
    const rev = t.rev;
    t.clearQueue();
    expect(t.rev).toBe(rev);
  });

  test("a failed turn and a closed session keep the queue", () => {
    const t = new Thread();
    t.startTurn("go");
    t.enqueue("later");
    t.failTurn("boom");
    expect(t.state().queued).toHaveLength(1);
    t.close("agent died");
    expect(t.state().queued).toHaveLength(1);
  });
});

describe("slash commands", () => {
  test("available_commands_update fills state.commands", () => {
    const t = new Thread();
    expect(t.state().commands).toEqual([]);
    const rev = t.rev;
    t.apply({
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "review", description: "Review the changes", input: { hint: "what to look at" } },
        { name: "/compact", description: "" },
        { name: "review", description: "duplicate" },
        { name: "  ", description: "no name" },
      ],
    });
    expect(t.state().commands).toEqual([
      { name: "review", description: "Review the changes", hint: "what to look at" },
      { name: "compact" },
    ]);
    expect(t.rev).toBeGreaterThan(rev);
    expect(t.items).toHaveLength(0);
  });

  test("the list is capped at 300 and replaced as a whole", () => {
    const t = new Thread();
    t.apply({
      sessionUpdate: "available_commands_update",
      availableCommands: Array.from({ length: 400 }, (_, i) => ({ name: `c${i}`, description: "x" })),
    });
    expect(t.state().commands).toHaveLength(COMMANDS_MAX);
    t.apply({ sessionUpdate: "available_commands_update", availableCommands: [] });
    expect(t.state().commands).toEqual([]);
  });
});

describe("serialise / restore", () => {
  const roundTrip = (t: Thread) => Thread.restore(JSON.parse(JSON.stringify(t.serialise())));

  function busyThread(): Thread {
    const t = new Thread(() => 1000);
    t.setConfigOptions([
      { type: "select", id: "model", name: "Model", category: "model", currentValue: "fast", options: [{ value: "fast", name: "Fast" }] },
    ]);
    t.setModes({ currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }] });
    t.apply({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review" }] });
    t.startTurn("first");
    t.apply(agent("answer"));
    t.endTurn("end_turn");
    t.apply({ sessionUpdate: "session_info_update", title: "A title" });
    t.apply({ sessionUpdate: "usage_update", used: 5, size: 50 });
    t.startTurn("second");
    t.apply({ sessionUpdate: "plan", entries: [{ content: "step", priority: "high", status: "in_progress" }] });
    t.apply({ sessionUpdate: "tool_call", toolCallId: "c1", title: "Edit", kind: "edit", status: "in_progress" });
    t.apply({ sessionUpdate: "tool_call", toolCallId: "c2", title: "Read", kind: "read", status: "completed" });
    t.addPermission({ toolCall: { toolCallId: "c1", title: "Edit" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] });
    t.apply(agent("half an ans"));
    t.enqueue("queued one", ["a.txt"]);
    return t;
  }

  test("a thread saved in the middle of a turn comes back settled", () => {
    const live = busyThread();
    expect(live.activeTurn).toBe(true);
    const back = roundTrip(live);

    expect(back.activeTurn).toBe(false);
    expect(back.items.map((i) => [i.id, i.kind])).toEqual(live.items.map((i) => [i.id, i.kind]));
    expect(messages(back).map((m) => [m.role, m.text, m.streaming])).toEqual([
      ["user", "first", false],
      ["agent", "answer", false],
      ["user", "second", false],
      ["agent", "half an ans", false],
    ]);
    expect(back.get("c1")).toMatchObject({ kind: "tool", status: "failed", toolKind: "edit" });
    expect(back.get("c2")).toMatchObject({ kind: "tool", status: "completed" });
    expect(only(back, "permission")[0]).toMatchObject({ resolved: "cancelled", toolId: "c1" });
    expect(back.hasPendingPermission()).toBe(false);
    expect(only(back, "plan")[0]!.entries).toEqual([{ content: "step", priority: "high", status: "in_progress" }]);

    const state = back.state();
    expect(state).toMatchObject({ activeTurn: false, usage: { used: 5, size: 50 } });
    expect(state.configOptions.map((o) => o.id)).toEqual(["model", "mode"]);
    expect(state.commands).toEqual([{ name: "review", description: "Review" }]);
    expect(state.queued).toEqual([{ id: live.queue[0]!.id, text: "queued one" }]);
    expect(back.queue[0]!.files).toEqual(["a.txt"]);
    expect(back.title).toBe("A title");
    expect(back.items.every((i) => i.ts === 1000)).toBe(true);
  });

  test("revisions continue far above the stored ones, and what was settled counts as changed", () => {
    const live = busyThread();
    const seen = live.rev;
    const back = roundTrip(live);
    expect(back.rev).toBeGreaterThanOrEqual(seen + RESTORE_REV_JUMP);
    const changed = back.snapshot(seen).items;
    expect(changed.map((i) => i.id).sort()).toEqual([live.items.at(-1)!.id, "c1", only(live, "permission")[0]!.id].sort());
    expect(changed.every((i) => i.rev > seen + RESTORE_REV_JUMP)).toBe(true);
    expect(back.items[0]!.rev).toBe(live.items[0]!.rev);
  });

  test("the restored thread keeps working: new ids do not collide, tools are found again", () => {
    const back = roundTrip(busyThread());
    const ids = new Set(back.items.map((i) => i.id));
    back.startTurn("third");
    back.apply(agent("more"));
    back.apply({ sessionUpdate: "tool_call_update", toolCallId: "c2", title: "Read again" });
    back.addPermission({ toolCall: { toolCallId: "c9", title: "New" }, options: [] });
    const fresh = back.items.filter((i) => !ids.has(i.id));
    expect(fresh.map((i) => i.kind)).toEqual(["message", "message", "tool", "permission"]);
    expect(new Set(back.items.map((i) => i.id)).size).toBe(back.items.length);
    expect(back.get("c2")).toMatchObject({ title: "Read again" });
    const q = back.enqueue("another");
    expect(back.queue.map((x) => x.id)).toEqual([back.queue[0]!.id, q]);
    expect(new Set(back.queue.map((x) => x.id)).size).toBe(2);
  });

  test("a tool whose item id differs from its call id is still found after a restore", () => {
    const t = new Thread();
    t.apply(agent("x", "dup"));
    t.apply({ sessionUpdate: "tool_call", toolCallId: "dup", title: "Tool", status: "completed" });
    const itemId = only(t, "tool")[0]!.id;
    expect(itemId).not.toBe("dup");
    const back = roundTrip(t);
    back.apply({ sessionUpdate: "tool_call_update", toolCallId: "dup", title: "Renamed" });
    expect(only(back, "tool")).toHaveLength(1);
    expect(back.get(itemId)).toMatchObject({ title: "Renamed" });
  });

  test("the error of a crashed session is kept, and reopen() clears it", () => {
    const t = new Thread();
    t.startTurn("x");
    t.close("agent died");
    const back = roundTrip(t);
    expect(back.state().error).toBe("agent died");
    expect(only(back, "notice")).toHaveLength(1);
    const rev = back.rev;
    back.reopen();
    expect(back.state().error).toBeUndefined();
    expect(back.rev).toBe(rev + 1);
    back.close("died again");
    expect(only(back, "notice").map((n) => n.text)).toEqual(["agent died", "died again"]);
  });

  test("damaged data: bad items are dropped, garbage is refused", () => {
    const data = JSON.parse(JSON.stringify(busyThread().serialise()));
    data.items.push(null, { id: 5, kind: "message" }, { id: "x1", kind: "unknown" }, { id: "x2", kind: "message", role: "agent" });
    data.items.push({ id: "c2", kind: "notice", level: "info", text: "duplicate id" });
    data.items.push({ id: "ok", kind: "notice", level: "weird", text: "kept", rev: "NaN" });
    data.queue = [{ id: "q1" }, "junk", { id: "q2", text: "fine", files: [3, "f.txt"] }];
    data.commands = "nope";
    data.configOptions = [{ id: "broken" }, null];
    data.modes = { currentModeId: 1 };
    data.usage = "lots";
    const back = Thread.restore(data);
    expect(back.items.map((i) => i.id)).not.toContain("x1");
    expect(back.items.at(-1)).toMatchObject({ id: "ok", level: "info", text: "kept", rev: 0 });
    expect(back.items.filter((i) => i.id === "c2")).toHaveLength(1);
    expect(back.queue).toEqual([{ id: "q2", text: "fine", files: ["f.txt"] }]);
    expect(back.state()).toMatchObject({ commands: [], configOptions: [] });
    expect(back.state().usage).toBeUndefined();

    for (const bad of [null, 7, "text", [], {}, { items: "no" }]) expect(() => Thread.restore(bad)).toThrow("not a stored thread");
    expect(Thread.restore({ items: [] }).items).toEqual([]);
  });

  test("onChange fires for every change that should be saved", () => {
    const t = new Thread();
    let n = 0;
    t.onChange = () => n++;
    const step = (fn: () => void) => {
      const before = n;
      fn();
      return n > before;
    };
    expect(step(() => t.startTurn("x"))).toBe(true);
    expect(step(() => t.apply(agent("y")))).toBe(true);
    expect(step(() => t.apply({ sessionUpdate: "usage_update", used: 1, size: 2 }))).toBe(true);
    expect(step(() => t.apply({ sessionUpdate: "session_info_update", title: "T" }))).toBe(true);
    expect(step(() => t.enqueue("q"))).toBe(true);
    expect(step(() => t.endTurn("end_turn"))).toBe(true);
    expect(step(() => t.setConfigOptions([]))).toBe(true);
    expect(step(() => t.snapshot())).toBe(false);
    expect(step(() => t.serialise())).toBe(false);
  });
});

describe("replayed history (session/load)", () => {
  test("replayed items are not added again; session-wide state still is", () => {
    const t = new Thread();
    t.startTurn("question");
    t.apply(agent("answer"));
    t.endTurn("end_turn");
    const before = t.items.length;
    const replay = (u: SessionUpdate) => t.apply(u, true);
    replay({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "question" } });
    replay(agent("answer"));
    replay(thought("hm"));
    replay({ sessionUpdate: "tool_call", toolCallId: "old", title: "Old tool" });
    replay({ sessionUpdate: "tool_call_update", toolCallId: "old", status: "completed" });
    replay({ sessionUpdate: "plan", entries: [{ content: "old", priority: "low", status: "completed" }] });
    expect(t.items).toHaveLength(before);

    replay({ sessionUpdate: "session_info_update", title: "Old title" });
    replay({ sessionUpdate: "usage_update", used: 9, size: 10 });
    replay({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "x", description: "X" }] });
    expect(t.title).toBe("Old title");
    expect(t.state()).toMatchObject({ usage: { used: 9, size: 10 }, commands: [{ name: "x", description: "X" }] });
    expect(t.items).toHaveLength(before);
  });
});

describe("firstAsk", () => {
  test("uses the first user message, on one line and cut short", () => {
    const t = new Thread();
    expect(t.firstAsk()).toBeUndefined();
    t.startTurn("  ");
    t.startTurn("fix   the\nlogin page");
    t.startTurn("later");
    expect(t.firstAsk()).toBe("fix the login page");
    const long = new Thread();
    long.startTurn("a".repeat(80));
    expect(long.firstAsk()).toBe("a".repeat(59) + "…");
  });
});
