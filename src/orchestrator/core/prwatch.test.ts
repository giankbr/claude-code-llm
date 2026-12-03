import { expect, test } from "bun:test";
import type { PrInfo } from "../gitlog.ts";
import { firstSeen, prNews, prNewsPrompt } from "./prwatch.ts";

const pr = (checks: PrInfo["checks"], feedback: PrInfo["feedback"] = []): PrInfo => ({ number: 7, url: "https://x/pull/7", title: "t", state: "open", draft: false, base: "main", head: "f", checks, feedback });

test("the first look sees what is there already", () => {
  const p = pr([{ name: "lint", status: "fail" }], [{ author: "a", body: "old", ts: 50, kind: "comment" }]);
  const seen = firstSeen(p, 100);
  expect(prNews(p, seen).news).toBeNull();
});

test("a new failure and a new comment are news once", () => {
  let seen = { failed: [], since: 100 } as { failed: string[]; since: number };
  const p = pr([{ name: "test", status: "fail", url: "https://ci/1" }, { name: "lint", status: "pass" }], [{ author: "ana", body: "add a test", ts: 200, kind: "comment" }]);
  const first = prNews(p, seen);
  expect(first.news?.failed.map((c) => c.name)).toEqual(["test"]);
  expect(first.news?.feedback.map((f) => f.body)).toEqual(["add a test"]);
  seen = first.seen;
  expect(prNews(p, seen).news).toBeNull();
  // Fixed, then failing again: news again.
  const fixed = prNews(pr([{ name: "test", status: "pass" }], p.feedback), seen);
  expect(fixed.news).toBeNull();
  expect(prNews(p, fixed.seen).news?.failed.map((c) => c.name)).toEqual(["test"]);
});

test("the prompt names the checks and the comments", () => {
  const text = prNewsPrompt({ number: 7, url: "https://x/pull/7" }, { failed: [{ name: "test", status: "fail", url: "https://ci/1" }], feedback: [{ author: "bo", body: "", ts: 1, kind: "review", state: "changes requested" }] });
  expect(text).toContain("#7");
  expect(text).toContain("- test (https://ci/1)");
  expect(text).toContain("- bo (changes requested): (no text)");
});
