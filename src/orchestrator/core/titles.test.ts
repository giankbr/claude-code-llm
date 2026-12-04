import { expect, test } from "bun:test";
import { cleanTitle, titlePrompt } from "./titles.ts";

test("cleanTitle keeps one plain line", () => {
  expect(cleanTitle('"Fix login page."\nextra')).toBe("Fix login page");
  expect(cleanTitle("Title: **Add dark mode**")).toBe("Add dark mode");
  expect(cleanTitle("  ")).toBeUndefined();
  expect(cleanTitle("x".repeat(80))).toBe("x".repeat(59) + "…");
});

test("titlePrompt cuts long text", () => {
  const p = titlePrompt("a ".repeat(1000), "");
  expect(p).toContain("Request: ");
  expect(p).not.toContain("Reply: ");
  expect(p.length).toBeLessThan(900);
});
