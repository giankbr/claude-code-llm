import { expect, test } from "bun:test";
import type { ThreadItem } from "../protocol.ts";
import { BUILD_MARK, PLAN_NOTE, buildPrompt, isPlanAsk, planAsk, planAt, planOfBuild, specOf, stripPlanAsk } from "./plan.ts";

let n = 0;
const msg = (role: "user" | "agent" | "thought", text: string, streaming = false): ThreadItem => ({ id: `i${++n}`, rev: n, ts: n, kind: "message", role, text, streaming });

test("the planning note stays short", () => {
  expect(PLAN_NOTE.split(/\s+/).length).toBeLessThanOrEqual(120);
});

test("a plan ask wraps the text once and strips back to it", () => {
  const asked = planAsk("Add dark mode  ");
  expect(asked.startsWith("Add dark mode\n\n")).toBe(true);
  expect(asked.endsWith(PLAN_NOTE)).toBe(true);
  expect(planAsk(asked)).toBe(asked);
  expect(isPlanAsk(asked)).toBe(true);
  expect(isPlanAsk("Add dark mode")).toBe(false);
  expect(stripPlanAsk(asked)).toBe("Add dark mode");
  expect(stripPlanAsk("plain text")).toBe("plain text");
});

test("a build prompt carries the plan and the request, and the plan reads back", () => {
  const p = buildPrompt("## Goal\nDark mode\n\n## Acceptance criteria\n- [ ] toggle works", "Add dark mode");
  expect(p.startsWith(BUILD_MARK)).toBe(true);
  expect(p).toContain("Done means every acceptance criterion holds; run the project's checks");
  expect(p).toContain("<request>\nAdd dark mode\n</request>");
  expect(planOfBuild(p)).toBe("## Goal\nDark mode\n\n## Acceptance criteria\n- [ ] toggle works");
  expect(buildPrompt("x")).not.toContain("<request>");
  expect(planOfBuild("hello")).toBeUndefined();
});

test("the spec of a thread is the plan in its first message", () => {
  expect(specOf([msg("user", buildPrompt("the plan")), msg("agent", "done")])).toBe("the plan");
  expect(specOf([msg("user", "hi")])).toBeUndefined();
  expect(specOf([])).toBeUndefined();
});

test("planAt takes the reply and every plan ask of that run", () => {
  const items = [
    msg("user", "unrelated"),
    msg("agent", "ok"),
    msg("user", planAsk("Add dark mode")),
    msg("agent", "plan v1"),
    msg("user", planAsk("Also cover the settings page")),
    msg("thought", "hmm"),
    msg("agent", "plan v2"),
  ];
  expect(planAt(items, items[6]!.id)).toEqual({ plan: "plan v2", ask: "Add dark mode\n\nAlso cover the settings page" });
  expect(planAt(items, items[1]!.id)).toEqual({ plan: "ok", ask: "unrelated" });
  expect(planAt([msg("agent", "solo")], `i${n}`)).toEqual({ plan: "solo" });
  expect(() => planAt(items, items[0]!.id)).toThrow();
  expect(() => planAt(items, "nope")).toThrow();
  const live = msg("agent", "half", true);
  expect(() => planAt([live], live.id)).toThrow();
});
