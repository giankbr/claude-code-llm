import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BUILTIN_DIR, builtinNames, builtinReport, installBuiltin, removeBuiltin } from "./builtinskills.ts";
import { parseSkillHead } from "./skills.ts";

const home = () => mkdtempSync(path.join(os.tmpdir(), "podyum-skills-"));

test("every built-in skill has a podyum- name matching its folder and a description", () => {
  const names = builtinNames();
  expect(names.length).toBeGreaterThanOrEqual(8);
  for (const n of names) {
    const head = parseSkillHead(readFileSync(path.join(BUILTIN_DIR, n, "SKILL.md"), "utf8"));
    expect(head.name).toBe(n);
    expect((head.description ?? "").length).toBeGreaterThan(30);
    expect((head.description ?? "").length).toBeLessThan(400);
  }
});

test("install copies into both roots, marks them, and remove takes them away", () => {
  const h = home();
  expect(builtinReport(h).installed).toBe(false);
  expect(installBuiltin(h)).toEqual([]);
  const r = builtinReport(h);
  expect(r.installed).toBe(true);
  expect(r.skills.every((s) => s.state === "current")).toBe(true);
  expect(existsSync(path.join(h, ".claude", "skills", "podyum-verify", ".podyum.json"))).toBe(true);
  expect(existsSync(path.join(h, ".agents", "skills", "podyum-verify", "SKILL.md"))).toBe(true);
  expect(removeBuiltin(h)).toEqual([]);
  expect(existsSync(path.join(h, ".claude", "skills", "podyum-verify"))).toBe(false);
});

test("a skill the user edited or a folder that is not ours is left alone", () => {
  const h = home();
  installBuiltin(h);
  const edited = path.join(h, ".claude", "skills", "podyum-plan", "SKILL.md");
  writeFileSync(edited, "mine");
  const taken = path.join(h, ".agents", "skills", "podyum-tdd");
  removeBuiltin(h);
  mkdirSync(taken, { recursive: true });
  writeFileSync(path.join(taken, "SKILL.md"), "other");
  expect(readFileSync(edited, "utf8")).toBe("mine");
  const skipped = installBuiltin(h);
  expect(skipped).toContain(path.dirname(edited));
  expect(skipped).toContain(taken);
  expect(readFileSync(path.join(taken, "SKILL.md"), "utf8")).toBe("other");
  expect(builtinReport(h).skills.find((s) => s.name === "podyum-plan")?.state).toBe("edited");
});

test("refreshing only updates skills that are already installed", () => {
  const h = home();
  installBuiltin(h, BUILTIN_DIR, true);
  expect(builtinReport(h).installed).toBe(false);
});
