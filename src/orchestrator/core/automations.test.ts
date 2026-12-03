import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutomationStore, isDue, nextRun, readAutomation, readSchedule } from "./automations.ts";

const at = (h: number, m = 0) => new Date(2026, 0, 10, h, m).getTime();
const base = { id: "a1", name: "Daily check", agent: "claude", cwd: "/work/app", prompt: "run the tests", enabled: true };

test("schedules are checked and clamped", () => {
  expect(readSchedule({ kind: "interval", minutes: 1 })).toEqual({ kind: "interval", minutes: 15 });
  expect(readSchedule({ kind: "daily", at: "09:30" })).toEqual({ kind: "daily", at: "09:30" });
  expect(readSchedule({ kind: "daily", at: "25:00" })).toBeUndefined();
  expect(readSchedule({ kind: "weekly" })).toBeUndefined();
});

test("an automation needs an agent, an absolute folder, a prompt and a schedule", () => {
  const ok = { ...base, schedule: { kind: "daily", at: "09:00" } };
  expect(readAutomation(ok, 1)?.name).toBe("Daily check");
  expect(readAutomation({ ...ok, cwd: "relative" }, 1)).toBeUndefined();
  expect(readAutomation({ ...ok, prompt: " " }, 1)).toBeUndefined();
  expect(readAutomation({ ...ok, name: "" }, 1)?.name).toBe("run the tests");
});

test("an interval counts from the last run", () => {
  const a = { ...base, schedule: { kind: "interval" as const, minutes: 60 }, createdAt: at(8) };
  expect(isDue(a, at(8, 59))).toBe(false);
  expect(isDue(a, at(9))).toBe(true);
  expect(isDue({ ...a, lastRunAt: at(9) }, at(9, 30))).toBe(false);
  expect(isDue({ ...a, enabled: false }, at(12))).toBe(false);
});

test("a daily one runs once per day, after its time", () => {
  const a = { ...base, schedule: { kind: "daily" as const, at: "09:00" }, createdAt: at(7) };
  expect(isDue(a, at(8, 59))).toBe(false);
  expect(isDue(a, at(9))).toBe(true);
  expect(isDue(a, at(17))).toBe(true); // the daemon was off at nine
  expect(isDue({ ...a, lastRunAt: at(9, 1) }, at(17))).toBe(false);
  expect(nextRun({ ...a, lastRunAt: at(9, 1) }, at(17))).toBe(new Date(2026, 0, 11, 9).getTime());
  // Made after today's time: it waits for tomorrow instead of running at once.
  expect(isDue({ ...a, createdAt: at(10) }, at(11))).toBe(false);
});

test("the store keeps run records across edits and survives a reload", () => {
  const file = path.join(realpathSync(mkdtempSync(path.join(os.tmpdir(), "podyum-auto-"))), "automations.json");
  let now = at(8);
  const store = new AutomationStore(file, () => now);
  const made = store.save({ ...base, id: undefined, schedule: { kind: "daily", at: "09:00" } });
  expect(made.id).toMatch(/^a[a-z0-9]+$/);
  now = at(9);
  store.ran(made.id, { threadId: "t7" });
  store.save({ ...made, prompt: "run the tests twice", lastThreadId: "t999" });
  const again = new AutomationStore(file, () => now).get(made.id)!;
  expect(again.prompt).toBe("run the tests twice");
  expect(again.lastThreadId).toBe("t7");
  expect(again.lastRunAt).toBe(at(9));
  expect(() => store.save({ ...base, id: "bad id", schedule: { kind: "daily", at: "09:00" } })).toThrow();
  store.remove(made.id);
  expect(new AutomationStore(file).all()).toEqual([]);
});
