import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSkills, parseSkillHead } from "./skills.ts";

export const BUILTIN_DIR = fileURLToPath(new URL("./skills-builtin/", import.meta.url));
const MARK = ".podyum.json";

export type BuiltinState = "missing" | "current" | "old" | "edited" | "taken";
export type BuiltinSkill = { name: string; description: string; state: BuiltinState; same: string[]; parked: string[] };

export const SAME_AS: Record<string, string[]> = {
  "podyum-debugging": ["systematic-debugging", "debugging", "debug"],
  "podyum-tdd": ["test-driven-development", "tdd"],
  "podyum-verify": ["verification-before-completion", "verify-before-completion"],
  "podyum-plan": ["writing-plans", "write-plan", "plan"],
  "podyum-review": ["code-review", "requesting-code-review", "receiving-code-review", "pr-review-toolkit", "review-agent", "review-pr"],
  "podyum-frontend-design": ["frontend-design"],
  "podyum-ui-audit": ["interface-review", "web-design-guidelines", "ui-audit", "better-interface"],
  "podyum-webapp-testing": ["webapp-testing", "playwright", "playwright-testing"],
  "podyum-clone-site": ["clone-website", "website-clone", "clone-site", "site-clone", "web-clone"],
};

export function sameSkills(have: readonly string[]): Record<string, string[]> {
  const names = new Set(have.map((n) => n.toLowerCase()));
  const out: Record<string, string[]> = {};
  for (const [k, list] of Object.entries(SAME_AS)) out[k] = list.filter((n) => names.has(n));
  return out;
}
export type BuiltinReport = { installed: boolean; skills: BuiltinSkill[]; roots: string[] };

export function builtinRoots(home = os.homedir()): string[] {
  return [path.join(home, ".claude", "skills"), path.join(home, ".agents", "skills")];
}

function files(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === MARK) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...files(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

export function hashSkill(dir: string): string {
  const h = createHash("sha256");
  for (const rel of files(dir)) {
    h.update(rel.split(path.sep).join("/"));
    h.update("\0");
    h.update(readFileSync(path.join(dir, rel)));
    h.update("\0");
  }
  return h.digest("hex");
}

export function builtinNames(from = BUILTIN_DIR): string[] {
  if (!existsSync(from)) return [];
  return readdirSync(from).filter((n) => n.startsWith("podyum-") && existsSync(path.join(from, n, "SKILL.md"))).sort();
}

function mark(dir: string): { sha?: string } | undefined {
  try { return JSON.parse(readFileSync(path.join(dir, MARK), "utf8")) as { sha?: string }; } catch { return undefined; }
}

function stateOf(target: string, want: string): BuiltinState {
  if (!existsSync(target)) return "missing";
  const m = mark(target);
  if (!m?.sha) return "taken";
  let now: string;
  try { now = hashSkill(target); } catch { return "edited"; }
  if (now !== m.sha) return "edited";
  return now === want ? "current" : "old";
}

const worst = (states: BuiltinState[]): BuiltinState => {
  for (const s of ["taken", "edited", "missing", "old"] as const) if (states.includes(s)) return s;
  return "current";
};

export function builtinReport(home = os.homedir(), from = BUILTIN_DIR, stateDir?: string): BuiltinReport {
  const roots = builtinRoots(home);
  const same = sameSkills(listSkills(home).map((s) => s.name));
  const parked = stateDir ? readParked(stateDir) : [];
  const skills = builtinNames(from).map((name) => {
    const src = path.join(from, name);
    const want = hashSkill(src);
    const head = parseSkillHead(readFileSync(path.join(src, "SKILL.md"), "utf8").slice(0, 8192));
    return { name, description: head.description ?? "", state: worst(roots.map((r) => stateOf(path.join(r, name), want))), same: same[name] ?? [], parked: [...new Set(parked.filter((p) => p.skill === name).map((p) => p.twin))] };
  });
  const tilde = (p: string) => (p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p);
  return { installed: skills.some((s) => s.state === "current" || s.state === "old" || s.state === "edited"), skills, roots: roots.map(tilde) };
}

export function installBuiltin(home = os.homedir(), from = BUILTIN_DIR, onlyInstalled = false, only?: readonly string[]): string[] {
  const skipped: string[] = [];
  for (const name of builtinNames(from)) {
    if (only && !only.includes(name)) continue;
    const src = path.join(from, name);
    const want = hashSkill(src);
    for (const root of builtinRoots(home)) {
      const target = path.join(root, name);
      const state = stateOf(target, want);
      if (state === "current") continue;
      if (state === "taken" || state === "edited") { skipped.push(target); continue; }
      if (state === "missing" && onlyInstalled) continue;
      mkdirSync(root, { recursive: true });
      rmSync(target, { recursive: true, force: true });
      cpSync(src, target, { recursive: true });
      writeFileSync(path.join(target, MARK), JSON.stringify({ source: "podyum", sha: want }, null, 2) + "\n");
    }
  }
  return skipped;
}

export function removeBuiltin(home = os.homedir(), from = BUILTIN_DIR, only?: readonly string[]): string[] {
  const kept: string[] = [];
  for (const name of builtinNames(from)) {
    if (only && !only.includes(name)) continue;
    for (const root of builtinRoots(home)) {
      const target = path.join(root, name);
      if (!existsSync(target)) continue;
      const m = mark(target);
      if (!m?.sha) { kept.push(target); continue; }
      let now = "";
      try { now = hashSkill(target); } catch {  }
      if (now !== m.sha) { kept.push(target); continue; }
      rmSync(target, { recursive: true, force: true });
    }
  }
  return kept;
}

export function updateBuiltin(stateDir: string, home = os.homedir(), from = BUILTIN_DIR): string[] {
  installBuiltin(home, from, true);
  const file = path.join(stateDir, "skills-known.json");
  const names = builtinNames(from);
  const report = builtinReport(home, from);
  let known: string[];
  try { known = JSON.parse(readFileSync(file, "utf8")); if (!Array.isArray(known)) throw new Error(); }
  catch { known = report.skills.filter((s) => s.state !== "missing").map((s) => s.name); }
  const fresh = report.installed ? names.filter((n) => !known.includes(n)) : [];
  if (fresh.length) {
    installBuiltin(home, from, false, fresh);
    parkTwins(fresh, stateDir, home);
  }
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(file, JSON.stringify(names) + "\n");
  return fresh;
}

export type Parked = { skill: string; twin: string; from: string; to: string };

export function twinRoots(home = os.homedir()): string[] {
  return [
    path.join(home, ".claude", "skills"),
    path.join(home, ".agents", "skills"),
    path.join(home, ".codex", "skills"),
    path.join(home, ".config", "opencode", "skills"),
    path.join(home, ".gemini", "skills"),
  ];
}

const parkFile = (stateDir: string) => path.join(stateDir, "skills-off.json");

export function readParked(stateDir: string): Parked[] {
  try {
    const raw = JSON.parse(readFileSync(parkFile(stateDir), "utf8"));
    return Array.isArray(raw) ? raw.filter((p): p is Parked => !!p && typeof p.from === "string" && typeof p.to === "string" && typeof p.skill === "string" && typeof p.twin === "string") : [];
  } catch { return []; }
}

const writeParked = (stateDir: string, list: Parked[]) => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(parkFile(stateDir), JSON.stringify(list, null, 2) + "\n");
};

function move(from: string, to: string): void {
  mkdirSync(path.dirname(to), { recursive: true });
  try { renameSync(from, to); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

function skillNameAt(dir: string): string {
  try { return (parseSkillHead(readFileSync(path.join(dir, "SKILL.md"), "utf8").slice(0, 8192)).name || path.basename(dir)).toLowerCase(); }
  catch { return path.basename(dir).toLowerCase(); }
}

export function parkTwins(skills: readonly string[], stateDir: string, home = os.homedir()): Parked[] {
  const list = readParked(stateDir);
  const done: Parked[] = [];
  for (const root of twinRoots(home)) {
    let names: string[] = [];
    try { names = readdirSync(root); } catch { continue; }
    for (const entry of names) {
      if (entry.startsWith("podyum-") || entry.startsWith(".")) continue;
      const from = path.join(root, entry);
      try { if (!lstatSync(from).isDirectory() && !lstatSync(from).isSymbolicLink()) continue; } catch { continue; }
      const twin = skillNameAt(from);
      const skill = skills.find((k) => (SAME_AS[k] ?? []).includes(twin) || (SAME_AS[k] ?? []).includes(entry.toLowerCase()));
      if (!skill) continue;
      const to = path.join(stateDir, "skills-off", createHash("sha256").update(root).digest("hex").slice(0, 8), entry);
      if (existsSync(to)) continue;
      try { move(from, to); } catch { continue; }
      const p = { skill, twin, from, to };
      list.push(p); done.push(p);
    }
  }
  writeParked(stateDir, list);
  return done;
}

export function restoreTwins(stateDir: string, skills?: readonly string[]): { restored: Parked[]; kept: Parked[] } {
  const restored: Parked[] = [], kept: Parked[] = [], left: Parked[] = [];
  for (const p of readParked(stateDir)) {
    if (skills && !skills.includes(p.skill)) { left.push(p); continue; }
    if (existsSync(p.from) || !existsSync(p.to)) { kept.push(p); if (existsSync(p.to)) left.push(p); continue; }
    try { move(p.to, p.from); restored.push(p); } catch { kept.push(p); left.push(p); }
  }
  writeParked(stateDir, left);
  return { restored, kept };
}
