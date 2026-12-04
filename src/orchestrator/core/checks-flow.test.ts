import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ThreadItem } from "../protocol.ts";
import { TestDaemon, waitFor, type Item } from "./testing/harness.ts";

const running: TestDaemon[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const d of running.splice(0)) await d.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function edited(checks: unknown): Promise<{ d: TestDaemon; dir: string; id: string }> {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "podyum-checks-")));
  dirs.push(dir);
  const d = new TestDaemon(dir);
  running.push(d);
  await d.start();
  await d.setSettings({ checks });
  const { id } = await d.spawn("fake");
  await d.prompt(id, `edit ${path.join(dir, "out.txt")}`);
  const perm = await waitFor("permission", async () =>
    (await d.thread(id)).items.find((i): i is Item<"permission"> => i.kind === "permission" && !i.resolved)
  );
  await d.request({ type: "permission", sessionId: id, requestId: perm.id, optionId: "yes" });
  return { d, dir, id };
}

const notices = (items: ThreadItem[]) => items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
const asked = (items: ThreadItem[]) => items.flatMap((i) => (i.kind === "message" && i.role === "user" ? [i.text] : []));

test.skipIf(process.platform === "win32")("a failing check is sent to the agent, then passes after the fix turn; format runs on the changed file", async () => {
  const command = 'test -f passed || { touch passed; echo "src/a.ts(1,1): error TS2322"; exit 2; }';
  const { d, dir, id } = await edited({ on: true, command, format: "printf '%s\\n' >> fmt.log" });
  const items = await waitFor("checks passed", async () => {
    const t = await d.thread(id);
    return !t.state.activeTurn && notices(t.items).includes(`Checks passed: ${command}`) && t.items;
  }, 20_000);
  expect(notices(items).filter((n) => n.startsWith("Checks failed (exit code 2)"))).toHaveLength(1);
  const sent = asked(items);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("error TS2322");
  expect(sent[1]).toContain("Do not make other changes.");
  expect(readFileSync(path.join(dir, "fmt.log"), "utf8")).toBe("out.txt\n");
}, 30_000);

test.skipIf(process.platform === "win32")("checks stop after the set number of rounds", async () => {
  const command = "echo nope; exit 1";
  const { d, id } = await edited({ on: true, command, rounds: 1 });
  const items = await waitFor("gave up", async () => {
    const t = await d.thread(id);
    return !t.state.activeTurn && notices(t.items).includes(`Checks still failing after 1 round: ${command}`) && t.items;
  }, 20_000);
  expect(asked(items)).toHaveLength(2);
  await new Promise((r) => setTimeout(r, 500));
  expect(asked((await d.thread(id)).items)).toHaveLength(2);
}, 30_000);

test.skipIf(process.platform === "win32")("the review starts only once the checks pass, with every changed file", async () => {
  const command = 'test -f passed || { touch passed; echo "broken"; exit 2; }';
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "podyum-checks-")));
  dirs.push(dir);
  const d = new TestDaemon(dir);
  running.push(d);
  await d.start();
  await d.setSettings({ roles: [{ name: "Reviewer", agent: "fake" }], team: { review: "reviewer", sendBack: false }, checks: { on: true, command } });
  const { id } = await d.spawn("fake");
  await d.prompt(id, `edit ${path.join(dir, "out.txt")}`);
  const perm = await waitFor("permission", async () =>
    (await d.thread(id)).items.find((i): i is Item<"permission"> => i.kind === "permission" && !i.resolved)
  );
  await d.request({ type: "permission", sessionId: id, requestId: perm.id, optionId: "yes" });
  const review = await waitFor("review", async () => (await d.list()).find((s) => s.task?.kind === "review" && s.task.of === id), 20_000);
  const items = (await d.thread(id)).items;
  const passed = items.find((i) => i.kind === "notice" && i.text === `Checks passed: ${command}`);
  expect(passed).toBeDefined();
  expect(review.createdAt).toBeGreaterThanOrEqual(passed!.ts);
  const task = await waitFor("review task", async () => asked((await d.thread(review.id)).items)[0]);
  expect(task).toContain("- out.txt");
  expect(task).toContain('"No issues found."');
  expect((await d.list()).filter((s) => s.task?.kind === "review")).toHaveLength(1);
}, 30_000);
