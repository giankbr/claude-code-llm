import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BUILTIN_DIR, builtinNames, builtinReport, installBuiltin, parkTwins, readParked, removeBuiltin, restoreTwins, sameSkills, updateBuiltin } from "./builtinskills.ts";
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

test("a built-in skill with a twin the user already has is found, and each skill turns on and off alone", () => {
  expect(sameSkills(["frontend-design", "Code-Review", "other"])).toMatchObject({ "podyum-frontend-design": ["frontend-design"], "podyum-review": ["code-review"], "podyum-tdd": [] });
  const h = home();
  const mine = path.join(h, ".agents", "skills", "frontend-design");
  mkdirSync(mine, { recursive: true });
  writeFileSync(path.join(mine, "SKILL.md"), "---\nname: frontend-design\ndescription: mine\n---\n");
  const report = builtinReport(h);
  expect(report.skills.find((s) => s.name === "podyum-frontend-design")?.same).toEqual(["frontend-design"]);
  installBuiltin(h, BUILTIN_DIR, false, ["podyum-verify"]);
  expect(existsSync(path.join(h, ".claude", "skills", "podyum-frontend-design"))).toBe(false);
  expect(existsSync(path.join(h, ".claude", "skills", "podyum-verify"))).toBe(true);
  installBuiltin(h, BUILTIN_DIR, false, ["podyum-frontend-design"]);
  expect(existsSync(path.join(h, ".claude", "skills", "podyum-frontend-design"))).toBe(true);
  removeBuiltin(h, BUILTIN_DIR, ["podyum-frontend-design"]);
  expect(existsSync(path.join(h, ".claude", "skills", "podyum-frontend-design"))).toBe(false);
  expect(existsSync(path.join(h, ".claude", "skills", "podyum-verify"))).toBe(true);
});

test("turning a Podyum skill on parks the user's twin, and turning it off brings it back", () => {
  const h = home();
  const state = path.join(h, ".podyum");
  const mine = path.join(h, ".agents", "skills", "frontend-design");
  const other = path.join(h, ".claude", "skills", "my-own");
  for (const [dir, name] of [[mine, "frontend-design"], [other, "my-own"]] as const) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: x\n---\n`);
  }
  installBuiltin(h);
  const parked = parkTwins(builtinNames(), state, h);
  expect(parked.map((p) => p.twin)).toEqual(["frontend-design"]);
  expect(existsSync(mine)).toBe(false);
  expect(existsSync(other)).toBe(true);
  expect(builtinReport(h, BUILTIN_DIR, state).skills.find((s) => s.name === "podyum-frontend-design")?.parked).toEqual(["frontend-design"]);
  expect(restoreTwins(state, ["podyum-review"]).restored).toEqual([]);
  expect(existsSync(mine)).toBe(false);
  const back = restoreTwins(state);
  expect(back.restored.length).toBe(1);
  expect(readFileSync(path.join(mine, "SKILL.md"), "utf8")).toContain("frontend-design");
  expect(readParked(state)).toEqual([]);
});

test("a twin is not restored over a folder the user made again", () => {
  const h = home();
  const state = path.join(h, ".podyum");
  const mine = path.join(h, ".claude", "skills", "code-review");
  mkdirSync(mine, { recursive: true });
  writeFileSync(path.join(mine, "SKILL.md"), "---\nname: code-review\ndescription: x\n---\n");
  parkTwins(["podyum-review"], state, h);
  mkdirSync(mine, { recursive: true });
  writeFileSync(path.join(mine, "SKILL.md"), "new");
  const r = restoreTwins(state);
  expect(r.kept.length).toBe(1);
  expect(readFileSync(path.join(mine, "SKILL.md"), "utf8")).toBe("new");
  expect(readParked(state).length).toBe(1);
});

test("updateBuiltin adds a new skill only when the skills are on", () => {
  const h = mkdtempSync(path.join(os.tmpdir(), "ub-"));
  const state = path.join(h, ".podyum");
  expect(updateBuiltin(state, h)).toEqual([]);
  expect(existsSync(path.join(h, ".claude", "skills", "podyum-clone-site"))).toBe(false);
  const names = builtinNames().filter((n) => n !== "podyum-clone-site");
  installBuiltin(h, undefined, false, names);
  rmSync(path.join(state, "skills-known.json"), { force: true });
  expect(updateBuiltin(state, h)).toEqual(["podyum-clone-site"]);
  expect(existsSync(path.join(h, ".claude", "skills", "podyum-clone-site", "SKILL.md"))).toBe(true);
  removeBuiltin(h, undefined, ["podyum-clone-site"]);
  expect(updateBuiltin(state, h)).toEqual([]);
  expect(existsSync(path.join(h, ".claude", "skills", "podyum-clone-site"))).toBe(false);
});
