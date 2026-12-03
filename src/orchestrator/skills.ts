// Skills installed on this machine, for the settings page: every SKILL.md the
// supported agents would load from their user-level folders. Read-only; only the
// name and description from each file's front matter leave this module.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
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
    out.push({ name: meta.name || path.basename(dir), description: meta.description || "", source, plugin, path: tilde(dir) });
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
