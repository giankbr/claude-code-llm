/**
 * Files of a session's working folder: the list behind the `@` picker
 * (`GET /api/files`) and the check of the paths a prompt carries (see
 * CONTRACT.md, "Files in a prompt" and "HTTP additions").
 *
 * Everything is async (`execFile`, never a shell string) and nothing here
 * follows a path out of the working folder.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const FILES_LIMIT = 50;
export const WALK_LIMIT = 20_000;
export const PROMPT_FILES_MAX = 20;
export const QUERY_MAX = 500;
const CACHE_MS = 5_000;
const CACHE_FOLDERS = 16;
const GIT_TIMEOUT_MS = 15_000;
const SKIP_DIRS = new Set([".git", "node_modules"]);

/** Bad input from the caller (bad path, missing folder, ...). Shown to the user as is. */
export class FileInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileInputError";
  }
}

// ---------------------------------------------------------------- ranking (pure)

/**
 * Up to `limit` of `candidates` (paths with `/`) that contain `query`, ignoring
 * case. A match in the file name ranks above a match that needs the folder
 * part; within each group shorter paths come first, then alphabetical order.
 * An empty query returns the first `limit` candidates as they are.
 */
export function rankFiles(candidates: readonly string[], query: string, limit = FILES_LIMIT): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return candidates.slice(0, limit);
  const inName: string[] = [];
  const inPath: string[] = [];
  for (const file of candidates) {
    const lower = file.toLowerCase();
    if (!lower.includes(q)) continue;
    const name = lower.slice(lower.lastIndexOf("/") + 1);
    (name.includes(q) ? inName : inPath).push(file);
  }
  const order = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
  inName.sort(order);
  if (inName.length >= limit) return inName.slice(0, limit);
  inPath.sort(order);
  return [...inName, ...inPath].slice(0, limit);
}

// ---------------------------------------------------------------- candidates

/** Tracked plus untracked-not-ignored files below `folder`, or null when it is not in a git repository (or git is missing). */
function gitFiles(folder: string, git: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        git,
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        {
          cwd: folder,
          encoding: "utf8",
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
          env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        },
        (err, stdout) => {
          if (err) return resolve(null);
          // git lists untracked files apart from tracked ones; one sorted list is what the picker shows.
          resolve([...new Set(String(stdout).split("\0").filter(Boolean))].sort());
        }
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Files below `folder` for a folder that is not a git repository: skips
 * `.git`, `node_modules` and hidden folders, does not follow symlinks, and
 * stops at `limit` files.
 */
export async function walkFiles(folder: string, limit = WALK_LIMIT): Promise<string[]> {
  const out: string[] = [];
  const todo: string[] = [""];
  while (todo.length > 0 && out.length < limit) {
    const rel = todo.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(path.join(folder, rel), { withFileTypes: true });
    } catch {
      continue; // unreadable or gone meanwhile
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) todo.push(child);
      } else if (e.isFile()) {
        out.push(child);
        if (out.length >= limit) break;
      }
    }
  }
  return out;
}

const cache = new Map<string, { at: number; files: Promise<string[]> }>();

/** The candidate list of `folder`, cached for a few seconds. */
export function listCandidates(folder: string, deps: { git?: string; now?: () => number } = {}): Promise<string[]> {
  const now = (deps.now ?? Date.now)();
  const hit = cache.get(folder);
  if (hit && now - hit.at < CACHE_MS) return hit.files;
  const files = gitFiles(folder, deps.git ?? "git").then((tracked) => tracked ?? walkFiles(folder));
  cache.delete(folder);
  cache.set(folder, { at: now, files });
  while (cache.size > CACHE_FOLDERS) cache.delete(cache.keys().next().value!);
  // A failed listing is not kept.
  files.catch(() => cache.delete(folder));
  return files;
}

/** `GET /api/files`: up to 50 paths of `folder` matching `query`. */
export async function findFiles(folder: string, query: unknown, deps: { git?: string } = {}): Promise<string[]> {
  if (query !== undefined && query !== null && typeof query !== "string") throw new FileInputError("The search text must be text.");
  const q = typeof query === "string" ? query : "";
  if (q.length > QUERY_MAX) throw new FileInputError("The search text is too long.");
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(folder);
  } catch {
    throw new FileInputError("The working folder no longer exists.");
  }
  if (!stat.isDirectory()) throw new FileInputError("The working folder no longer exists.");
  return rankFiles(await listCandidates(folder, deps), q);
}

// ---------------------------------------------------------------- prompt files

function inside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * Check the `files` of a prompt: each a path relative to `folder` that exists
 * and stays inside it, also after symlinks are followed. Returns them
 * normalised (relative, `/`-separated, no duplicates). Throws a
 * `FileInputError` naming the first path that fails.
 */
export async function resolvePromptFiles(folder: string, files: unknown): Promise<string[]> {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files)) throw new FileInputError("The files must be a list of paths.");
  if (files.length > PROMPT_FILES_MAX) throw new FileInputError(`At most ${PROMPT_FILES_MAX} files can be added to one message.`);
  if (files.length === 0) return [];
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(folder);
  } catch {
    throw new FileInputError("The working folder no longer exists.");
  }
  const out: string[] = [];
  for (const p of files) {
    if (typeof p !== "string" || !p) throw new FileInputError("A file path is empty or not text.");
    const shown = p.length > 200 ? p.slice(0, 199) + "…" : p;
    if (p.includes("\0")) throw new FileInputError("A file path is not valid.");
    if (path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p)) {
      throw new FileInputError(`The path must be relative to the working folder: ${shown}`);
    }
    const abs = path.resolve(realRoot, p);
    if (!inside(realRoot, abs)) throw new FileInputError(`The path is outside the working folder: ${shown}`);
    let real: string;
    try {
      real = await fs.promises.realpath(abs);
    } catch {
      throw new FileInputError(`File not found: ${shown}`);
    }
    if (!inside(realRoot, real)) throw new FileInputError(`The path is outside the working folder: ${shown}`);
    const rel = path.relative(realRoot, abs).split(path.sep).join("/");
    if (!out.includes(rel)) out.push(rel);
  }
  return out;
}
