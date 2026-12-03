// Skills installed on this machine, for the settings page: every SKILL.md the
// supported agents would load from their user-level folders. Listing is
// read-only and returns only each file's name and description; installing
// (below) copies skill folders in from a repository or a local folder.
import { execFile } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type SkillInfo = {
  name: string;
  description: string;
  /** Which agent(s) load it, e.g. "Claude", "Codex", "Shared". */
  source: string;
  /** The plugin it ships in, for plugin skills. */
  plugin?: string;
  /** Folder holding SKILL.md, with the home folder shortened to "~". */
  path: string;
};

const MAX_SKILLS = 2000;
const HEAD_BYTES = 8192;

/** `name` and `description` from a SKILL.md front matter (plain, quoted, or folded `>` / `|` values). */
export function parseSkillHead(text: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const lines = (m[1] ?? "").split(/\r?\n/);
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(lines[i] ?? "");
    if (!kv) continue;
    const key = kv[1] ?? "";
    let value = (kv[2] ?? "").trim();
    if (/^[>|][+-]?$/.test(value) || value === "") {
      const parts: string[] = [];
      for (let next = lines[i + 1]; next !== undefined && (/^\s+\S/.test(next) || next.trim() === ""); next = lines[i + 1]) {
        parts.push(next.trim());
        i++;
      }
      value = parts.filter(Boolean).join(" ");
    } else {
      value = value.replace(/^(["'])(.*)\1$/, "$2");
    }
    out[key] = value;
  }
  return { name: out.name, description: out.description };
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function children(dir: string): string[] {
  try { return readdirSync(dir).filter((n) => n !== ".trash" && n !== "node_modules").map((n) => path.join(dir, n)); } catch { return []; }
}

/** Every user-level skill, deduplicated by real path, sorted by name. */
export function listSkills(home = os.homedir()): SkillInfo[] {
  const seen = new Set<string>();
  const out: SkillInfo[] = [];
  const tilde = (p: string) => (p === home || p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p);

  const add = (dir: string, source: string, plugin?: string): void => {
    if (out.length >= MAX_SKILLS) return;
    const file = path.join(dir, "SKILL.md");
    if (!existsSync(file)) return;
    let real: string;
    try { real = realpathSync(file); } catch { return; }
    if (seen.has(real)) return;
    seen.add(real);
    let head = "";
    try { head = readFileSync(real, "utf8").slice(0, HEAD_BYTES); } catch { return; }
    const meta = parseSkillHead(head);
    // The real folder: plugin manifests can record a path through another profile's symlink.
    out.push({ name: meta.name || path.basename(dir), description: meta.description || "", source, plugin, path: tilde(path.dirname(real)) });
  };
  // A skills folder holds one folder per skill; Codex also nests its built-ins under ".system".
  const scan = (root: string, source: string, plugin?: string): void => {
    for (const dir of children(root)) {
      if (!isDir(dir)) continue;
      if (path.basename(dir) === ".system") { scan(dir, source, plugin); continue; }
      add(dir, source, plugin);
    }
  };

  scan(path.join(home, ".agents", "skills"), "Shared");
  scan(path.join(home, ".claude", "skills"), "Claude");
  scan(path.join(home, ".codex", "skills"), "Codex");
  scan(path.join(home, ".config", "opencode", "skills"), "OpenCode");
  scan(path.join(home, ".config", "opencode", "skill"), "OpenCode");
  scan(path.join(home, ".gemini", "skills"), "Gemini");

  // Claude plugins: only the installed ones, at the path the manifest records.
  try {
    const manifest = JSON.parse(readFileSync(path.join(home, ".claude", "plugins", "installed_plugins.json"), "utf8"));
    const plugins = manifest && typeof manifest.plugins === "object" && manifest.plugins ? manifest.plugins : {};
    for (const [key, installs] of Object.entries(plugins)) {
      if (!Array.isArray(installs)) continue;
      const plugin = key.split("@")[0];
      for (const one of installs) {
        const at = one && typeof one.installPath === "string" ? one.installPath : "";
        if (at) scan(path.join(at, "skills"), "Claude", plugin);
      }
    }
  } catch { /* no plugins installed */ }

  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Installing skills from outside: a git repository or a folder on this machine.

export class SkillInstallError extends Error {}

export type SkillTarget = "claude" | "shared";
export type SkillInstallResult = {
  installed: { name: string; path: string }[];
  skipped: { name: string; reason: string }[];
};

const FIND_DEPTH = 5;
const FIND_MAX = 60;
const CLONE_TIMEOUT_MS = 90_000;

/** Where a kind of skill lives. "shared" is the cross-agent folder several agents read. */
export function skillRoot(target: SkillTarget, home = os.homedir()): string {
  return target === "shared" ? path.join(home, ".agents", "skills") : path.join(home, ".claude", "skills");
}

export type SkillSource =
  | { kind: "dir"; dir: string }
  | { kind: "git"; url: string; branch?: string; subpath?: string };

/**
 * What the user typed: a folder path, `owner/repo`, a GitHub page URL (with an
 * optional `/tree/<branch>/<folder>`), or an https git URL. Anything else is refused.
 */
export function parseSkillSource(input: string, home = os.homedir()): SkillSource {
  const text = input.trim();
  if (!text) throw new SkillInstallError("Enter a GitHub repository or a folder path.");
  if (text.startsWith("/") || text.startsWith("~")) {
    return { kind: "dir", dir: path.resolve(text.replace(/^~(?=\/|$)/, home)) };
  }
  const short = /^([\w.-]+)\/([\w.-]+)$/.exec(text);
  if (short) return { kind: "git", url: `https://github.com/${short[1]}/${(short[2] ?? "").replace(/\.git$/, "")}.git` };
  let url: URL;
  try { url = new URL(text); } catch { throw new SkillInstallError("That is not a repository URL or a folder path."); }
  if (url.protocol !== "https:" || url.username || url.password) throw new SkillInstallError("Only https repository URLs are supported.");
  if (url.hostname === "github.com") {
    const parts = url.pathname.split("/").filter(Boolean);
    const [owner, repo, kind, branch, ...rest] = parts;
    if (!owner || !repo) throw new SkillInstallError("That GitHub URL does not name a repository.");
    const base = `https://github.com/${owner}/${repo.replace(/\.git$/, "")}.git`;
    if ((kind === "tree" || kind === "blob") && branch) {
      // A link to SKILL.md itself means its folder.
      const folder = rest.at(-1) === "SKILL.md" ? rest.slice(0, -1) : rest;
      return { kind: "git", url: base, branch, subpath: folder.length ? folder.join("/") : undefined };
    }
    return { kind: "git", url: base };
  }
  return { kind: "git", url: url.toString() };
}

/** Folders under `root` that hold a SKILL.md (the root itself counts), nearest first. */
export function findSkillDirs(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (found.length >= FIND_MAX) return;
    if (existsSync(path.join(dir, "SKILL.md"))) { found.push(dir); return; } // a skill's own subfolders are its files
    if (depth >= FIND_DEPTH) return;
    for (const child of children(dir)) {
      const name = path.basename(child);
      if (name === ".git" || (name.startsWith(".") && name !== ".claude" && name !== ".agents")) continue;
      let st;
      try { st = lstatSync(child); } catch { continue; }
      if (st.isDirectory()) walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

function safeName(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 64);
}

/** Copy every skill found in `from` into the target folder. Existing skills are never overwritten. */
export function copySkills(from: string, target: SkillTarget, home = os.homedir()): SkillInstallResult {
  const dirs = findSkillDirs(from);
  if (!dirs.length) throw new SkillInstallError("No SKILL.md was found there.");
  const root = skillRoot(target, home);
  mkdirSync(root, { recursive: true });
  const result: SkillInstallResult = { installed: [], skipped: [] };
  for (const dir of dirs) {
    let head = "";
    try { head = readFileSync(path.join(dir, "SKILL.md"), "utf8").slice(0, HEAD_BYTES); } catch { /* unreadable */ }
    const name = safeName(parseSkillHead(head).name || path.basename(dir));
    if (!name) { result.skipped.push({ name: path.basename(dir), reason: "It has no usable name." }); continue; }
    const dest = path.join(root, name);
    if (existsSync(dest)) { result.skipped.push({ name, reason: "A skill with this name is already installed." }); continue; }
    // Symlinks are left out: a repository must not plant links that point elsewhere on this machine.
    cpSync(dir, dest, { recursive: true, filter: (src) => path.basename(src) !== ".git" && !lstatSync(src).isSymbolicLink() });
    result.installed.push({ name, path: dest === home || dest.startsWith(home + path.sep) ? "~" + dest.slice(home.length) : dest });
  }
  return result;
}

function git(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { timeout: CLONE_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 4 * 1024 * 1024 }, (err, _out, stderr) => {
      if (!err) return resolve();
      const last = String(stderr).trim().split("\n").at(-1) || err.message;
      reject(new SkillInstallError(`Could not download the repository: ${last.replace(/^fatal:\s*/, "")}`));
    });
  });
}

/** Install the skills a repository or folder holds. The download is shallow and is removed afterwards. */
export async function installSkills(input: string, target: SkillTarget, home = os.homedir()): Promise<SkillInstallResult> {
  const source = parseSkillSource(input, home);
  if (source.kind === "dir") {
    if (!isDir(source.dir)) throw new SkillInstallError("That folder does not exist.");
    return copySkills(source.dir, target, home);
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), "maestro-skill-"));
  try {
    const args = ["clone", "--depth", "1", "--single-branch", "--no-tags"];
    if (source.branch) args.push("--branch", source.branch);
    await git([...args, "--", source.url, tmp]);
    const from = source.subpath ? path.resolve(tmp, source.subpath) : tmp;
    if (from !== tmp && !from.startsWith(tmp + path.sep)) throw new SkillInstallError("That folder is outside the repository.");
    if (!isDir(from)) throw new SkillInstallError("That folder is not in the repository.");
    return copySkills(from, target, home);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
