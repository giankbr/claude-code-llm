import { describe, expect, test } from "bun:test";
import type { ThreadItem } from "../protocol.ts";
import { normaliseQuery, searchItems, searchThreads, snippet, SNIPPET_CHARS } from "./search.ts";

let seq = 0;
const msg = (role: "user" | "agent" | "thought", text: string): ThreadItem => ({
  id: `m${++seq}`, rev: seq, ts: seq, kind: "message", role, text, streaming: false,
});

describe("snippet", () => {
  test("a short text is returned whole, on one line", () => {
    expect(snippet("Fix the\n  login   bug\tnow", "login")).toBe("Fix the login bug now");
    expect(snippet("nothing here", "login")).toBeNull();
  });

  test("the search ignores case and keeps the text as written", () => {
    expect(snippet("The LoGiN page", "login")).toBe("The LoGiN page");
  });

  test("a long text is cut to about 160 chars around the first hit, with … at the cut ends", () => {
    const text = `${"alpha ".repeat(100)}NEEDLE ${"omega ".repeat(100)}`;
    const s = snippet(text, "needle")!;
    expect(s).toContain("NEEDLE");
    expect(s.startsWith("…")).toBe(true);
    expect(s.endsWith("…")).toBe(true);
    expect(s.length).toBeLessThanOrEqual(SNIPPET_CHARS + 2);
    expect(s.length).toBeGreaterThan(100);
    expect(s).not.toContain("\n");
    // whole words at both ends
    expect(s).toMatch(/^…alpha /);
    expect(s).toMatch(/ omega…$/);
  });

  test("a hit at the very start or end has no … on that side", () => {
    const tail = "x".repeat(300);
    expect(snippet(`needle ${tail}`, "needle")).toMatch(/^needle x+…$/);
    expect(snippet(`${tail} needle`, "needle")).toMatch(/^…x+ needle$/);
  });

  test("it is the first hit that is shown", () => {
    const text = `first needle ${"pad ".repeat(200)} second needle`;
    expect(snippet(text, "needle")).toContain("first needle");
  });

  test("a query across a line break matches the text as it is shown", () => {
    expect(snippet("one\ntwo", "one two")).toBe("one two");
  });

  test("a query longer than the window still gives a bounded snippet", () => {
    const long = "ab".repeat(100);
    const s = snippet(`start ${long} end`, long)!;
    expect(s.length).toBeLessThanOrEqual(SNIPPET_CHARS + 2);
  });
});

describe("normaliseQuery", () => {
  test("2–200 chars after trimming, lower case", () => {
    expect(normaliseQuery("  Ab ")).toBe("ab");
    expect(normaliseQuery(" a ")).toBeNull();
    expect(normaliseQuery("")).toBeNull();
    expect(normaliseQuery("x".repeat(200))).toBe("x".repeat(200));
    expect(normaliseQuery("x".repeat(201))).toBeNull();
    expect(normaliseQuery(undefined)).toBeNull();
    expect(normaliseQuery(42)).toBeNull();
  });
});

describe("searchItems / searchThreads", () => {
  test("user and agent messages match; thoughts, tools and notices do not", () => {
    const items: ThreadItem[] = [
      msg("user", "please fix the parser"),
      msg("thought", "the parser is odd"),
      msg("agent", "The Parser is fixed"),
      { id: "tool1", rev: 1, ts: 1, kind: "tool", title: "parser", toolKind: "read", status: "completed", detail: "parser.ts", content: [] },
      { id: "n1", rev: 1, ts: 1, kind: "notice", level: "info", text: "parser" },
    ];
    const hits = searchItems("t1", items, "parser");
    expect(hits.map((h) => [h.id, h.role])).toEqual([
      ["t1", "agent"],
      ["t1", "user"],
    ]);
    expect(hits[0]).toEqual({ id: "t1", itemId: items[2]!.id, role: "agent", snippet: "The Parser is fixed" });
  });

  test("at most 3 per thread (the newest), newest thread first, at most 50 in all", async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => msg("user", `hit number ${i}`));
    const old = { id: "t1", createdAt: 100, items: many(5) };
    const recent = { id: "t2", createdAt: 200, items: many(2) };
    const hits = await searchThreads([old, recent], " HIT ");
    expect(hits.map((h) => h.id)).toEqual(["t2", "t2", "t1", "t1", "t1"]);
    expect(hits.slice(2).map((h) => h.snippet)).toEqual(["hit number 4", "hit number 3", "hit number 2"]);

    const lots = Array.from({ length: 30 }, (_, i) => ({ id: `t${i + 1}`, createdAt: i, items: many(3) }));
    const capped = await searchThreads(lots, "hit");
    expect(capped).toHaveLength(50);
    expect(capped[0]!.id).toBe("t30");
    expect(capped.filter((h) => h.id === "t30")).toHaveLength(3);
    expect(capped.filter((h) => h.id === "t14")).toHaveLength(2); // the last thread that fits is cut at the limit
  });

  test("a query that is too short or too long finds nothing", async () => {
    const threads = [{ id: "t1", createdAt: 1, items: [msg("user", "a b c")] }];
    expect(await searchThreads(threads, "a")).toEqual([]);
    expect(await searchThreads(threads, "x".repeat(201))).toEqual([]);
    expect(await searchThreads(threads, null)).toEqual([]);
    expect(await searchThreads(threads, "a b")).toHaveLength(1);
  });
});
