import { expect, test } from "bun:test";
import type { Role, ThreadItem } from "../protocol.ts";
import { mergeSettings, defaultSettings } from "../settings.ts";
import { changedPaths, handoffPreface, handoffTranscript, matchOption, mentionedRole, pickRole, reviewIsClean, rolePreface } from "./roles.ts";

const roles: Role[] = [
  { id: "coder", name: "Coder", agent: "claude", when: "implement, fix, refactor" },
  { id: "reviewer", name: "Reviewer", agent: "codex", when: "review, audit", instructions: "Be strict." },
];
let n = 0;
const msg = (role: "user" | "agent" | "thought", text: string): ThreadItem => ({ id: `i${++n}`, rev: n, ts: n, kind: "message", role, text, streaming: false });
const edit = (path: string, status: "completed" | "failed" = "completed"): ThreadItem => ({
  id: `i${++n}`, rev: n, ts: n, kind: "tool", title: "Edit", toolKind: "edit", status, detail: path,
  content: [{ type: "diff", path, oldText: "a", newText: "b" }],
});

test("a role is named with @id at the start of a message only", () => {
  expect(mentionedRole("@reviewer check the auth flow", roles)).toEqual({ role: roles[1]!, rest: "check the auth flow" });
  expect(mentionedRole("  @Coder do it", roles)?.role.id).toBe("coder");
  expect(mentionedRole("look at @reviewer notes", roles)).toBeUndefined();
  expect(mentionedRole("@src/app.ts is broken", roles)).toBeUndefined();
  expect(mentionedRole("@reviewer", roles)).toBeUndefined();
});

test("automatic routing picks the role with the most matching words, whole words only", () => {
  expect(pickRole(roles, "Please review and audit this change")?.id).toBe("reviewer");
  expect(pickRole(roles, "fix the login bug")?.id).toBe("coder");
  expect(pickRole(roles, "what does this prefix mean?")).toBeUndefined();
  expect(pickRole(roles, "hello")).toBeUndefined();
});

test("changed files are those of the latest turn, without failed edits", () => {
  const items = [msg("user", "one"), edit("old.ts"), msg("user", "two"), edit("a.ts"), edit("a.ts"), edit("b.ts", "failed"), msg("agent", "done")];
  expect(changedPaths(items)).toEqual(["a.ts"]);
  expect(changedPaths([msg("user", "hi"), msg("agent", "hello")])).toEqual([]);
});

test("the role and handoff prefaces carry the conversation, not the thoughts", () => {
  const items = [msg("user", "add a cache"), msg("thought", "secret"), msg("agent", "added in cache.ts")];
  const role = rolePreface(roles[1]!, "claude", items);
  expect(role).toContain("Be strict.");
  expect(role).toContain("User: add a cache");
  expect(role).not.toContain("secret");
  expect(handoffPreface("claude", items)).toContain("Agent: added in cache.ts");
  expect(handoffPreface("claude", [])).toBe("");
  expect(handoffPreface("claude", items)).toContain("same folder");
  expect(handoffPreface("claude", items, "/old/place")).toContain("It worked in the folder /old/place");
  expect(handoffPreface("claude", items, "/old/place")).not.toContain("same folder");
});

test("a model is matched by value, name, then a part of either", () => {
  const option = { id: "model", name: "Model", currentValue: "a", options: [{ value: "claude-sonnet-5", name: "Sonnet 5" }, { value: "claude-opus-5", name: "Opus 5" }] };
  expect(matchOption(option, "opus")).toBe("claude-opus-5");
  expect(matchOption(option, "Sonnet 5")).toBe("claude-sonnet-5");
  expect(matchOption(option, "gpt")).toBeUndefined();
});

test("a clean review is not sent back", () => {
  expect(reviewIsClean("No issues")).toBe(true);
  expect(reviewIsClean("**No issues** found.")).toBe(true);
  expect(reviewIsClean("- auth.ts: token never expires")).toBe(false);
});

test("settings keep valid roles and drop a review role that does not exist", () => {
  const base = defaultSettings();
  const s = mergeSettings(base, { roles: [{ name: "Code Reviewer", agent: "codex", when: "review" }], team: { review: "code-reviewer", auto: true } });
  expect(s.roles).toEqual([{ id: "code-reviewer", name: "Code Reviewer", agent: "codex", when: "review" }]);
  expect(s.team).toEqual({ review: "code-reviewer", auto: true });
  const gone = mergeSettings(s, { roles: [] });
  expect(gone.roles).toBeUndefined();
  expect(gone.team).toEqual({ auto: true });
  expect(() => mergeSettings(base, { roles: [{ name: "Auto", agent: "claude" }] })).toThrow();
  expect(() => mergeSettings(base, { roles: [{ name: "A", agent: "x" }, { name: "a", agent: "y" }] })).toThrow();
  expect(() => mergeSettings(base, { roles: [{ name: "A" }] })).toThrow();
});

test("the handoff transcript keeps the newest talk, full user words and the last answer, within its size", () => {
  const long = "x".repeat(5000);
  const items = [msg("user", "first ask"), msg("agent", long), msg("user", "second ask " + long), msg("agent", "final " + long)];
  const t = handoffTranscript(items);
  expect(t).toContain("User: first ask");
  expect(t.split("\n\n")[1]!.length).toBeLessThan(1300);
  expect(t).toContain("final " + "x".repeat(4000));
  const many = Array.from({ length: 60 }, (_, i) => msg(i % 2 ? "agent" : "user", `m${i} ` + "y".repeat(1500)));
  const cut = handoffTranscript(many, 8000);
  expect(cut.length).toBeLessThanOrEqual(8200);
  expect(cut.startsWith("…")).toBe(true);
  expect(cut).toContain("m59 ");
});
