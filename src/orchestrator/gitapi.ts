/**
 * Git status / diff / commit-push-PR for the web GUI (see CONTRACT.md, "Git").
 *
 * Everything here is async (`execFile`, never a shell string) so a slow git or
 * `gh` call never blocks the server. All paths are relative to the root of the
 * repository that contains the working folder.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SessionMeta } from "./protocol.ts";

// ---------------------------------------------------------------- types

export type GitFileStatus = "modified" | "added" | "deleted" | "renamed" | "untracked";

export type GitFile = { path: string; status: GitFileStatus; added: number; removed: number };

export type GitPr = { url: string; number: number; state: string };

export type GitStatus = {
  isRepo: boolean;
  branch?: string;
  base?: string;
  hasUpstream?: boolean;
  ahead?: number;
  behind?: number;
  files: GitFile[];
  added: number;
  removed: number;
  pr?: GitPr | null;
};

export type GitAction = "commit" | "push" | "commit_push" | "create_pr" | "commit_push_pr";

export type GitStepName = "commit" | "push" | "pr";

export type GitStep = { step: GitStepName; ok: boolean; message: string };

export type GitActionResult = { ok: boolean; steps: GitStep[]; prUrl?: string };

/** Binaries to run. Tests point `gh` at a missing file; defaults come from PATH. */
export type GitDeps = { git?: string; gh?: string };

/** Bad input from the caller (bad path, not a repository, ...). Maps to HTTP 400. */
export class GitInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitInputError";
  }
}

/** A git/gh failure with a message that can be shown to the user. Maps to HTTP 500. */
export class GitFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitFailure";
  }
}

export const GIT_ACTIONS: readonly GitAction[] = ["commit", "push", "commit_push", "create_pr", "commit_push_pr"];

export const DIFF_CAP = 400_000;
const UNTRACKED_MAX_BYTES = 1_000_000;
const GH_VIEW_TIMEOUT_MS = 5_000;
const GH_CREATE_TIMEOUT_MS = 60_000;
const PUSH_TIMEOUT_MS = 120_000;
const GIT_TIMEOUT_MS = 30_000;
const MSG_GH_MISSING = "Install the GitHub CLI (gh) to open pull requests.";
const MSG_NOT_REPO = "Not a git repository.";

// ---------------------------------------------------------------- process runner

type Run = {
  /** Exit code; null when the process did not run or was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** The binary was not found. */
  missing: boolean;
  timedOut: boolean;
  /** Output was larger than maxBuffer; stdout holds the part that fitted. */
  overflow: boolean;
};

type RunOptions = { cwd: string; input?: string; timeoutMs?: number; maxBuffer?: number; env?: Record<string, string> };

function run(bin: string, args: string[], opts: RunOptions): Promise<Run> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof execFile>;
    try {
      child = execFile(
        bin,
        args,
        {
          cwd: opts.cwd,
          encoding: "utf8",
          timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
          maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
          windowsHide: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", NO_COLOR: "1", LC_ALL: "C", ...opts.env },
        },
        (err, stdout, stderr) => {
          const out = typeof stdout === "string" ? stdout : "";
          const errOut = typeof stderr === "string" ? stderr : "";
          if (!err) return resolve({ code: 0, stdout: out, stderr: errOut, missing: false, timedOut: false, overflow: false });
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
          // A missing cwd also reports ENOENT; only call the binary missing when the folder is there.
          const missing = e.code === "ENOENT" && fs.existsSync(opts.cwd);
          const overflow = e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          const timedOut = !overflow && !!e.killed;
          resolve({ code: typeof e.code === "number" ? e.code : null, stdout: out, stderr: errOut, missing, timedOut, overflow });
        }
      );
    } catch {
      return resolve({ code: null, stdout: "", stderr: "", missing: !fs.existsSync(bin) && fs.existsSync(opts.cwd), timedOut: false, overflow: false });
    }
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.input ?? "");
  });
}

const READ_ENV = { GIT_OPTIONAL_LOCKS: "0" };

/** Root of the repository containing `cwd`, or null. */
async function topLevel(git: string, cwd: string): Promise<string | null> {
  const r = await run(git, ["rev-parse", "--show-toplevel"], { cwd, env: READ_ENV });
  const out = r.stdout.replace(/\r?\n$/, "");
  return r.code === 0 && out ? out : null;
}

async function hasHead(git: string, root: string): Promise<boolean> {
  const r = await run(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: root, env: READ_ENV });
  return r.code === 0;
}

/** HEAD, or the empty tree when the repository has no commits yet. */
async function headOrEmptyTree(git: string, root: string): Promise<string | null> {
  if (await hasHead(git, root)) return "HEAD";
  const r = await run(git, ["hash-object", "-t", "tree", "--stdin"], { cwd: root, env: READ_ENV });
  const hash = r.stdout.trim();
  return r.code === 0 && hash ? hash : null;
}

// ---------------------------------------------------------------- parsing (pure)

export type ParsedStatus = {
  branch?: string;
  detached: boolean;
  /** No commits yet. */
  initial: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  files: { path: string; origPath?: string; status: GitFileStatus }[];
};

function statusFromXY(xy: string, renameEntry: boolean): GitFileStatus {
  const x = xy[0] ?? ".";
  const y = xy[1] ?? ".";
  if (renameEntry && (x === "R" || y === "R")) return "renamed";
  if (x === "D" || y === "D") return "deleted";
  if (x === "A" || y === "A" || x === "C" || y === "C") return "added";
  return "modified";
}

/** Parse `git status --porcelain=2 --branch -z`. */
export function parsePorcelainV2(out: string): ParsedStatus {
  const res: ParsedStatus = { detached: false, initial: false, ahead: 0, behind: 0, files: [] };
  const tokens = out.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    if (t.startsWith("# ")) {
      const rest = t.slice(2);
      const sp = rest.indexOf(" ");
      const key = sp === -1 ? rest : rest.slice(0, sp);
      const val = sp === -1 ? "" : rest.slice(sp + 1);
      if (key === "branch.oid") res.initial = val === "(initial)";
      else if (key === "branch.head") {
        if (val === "(detached)") res.detached = true;
        else res.branch = val;
      } else if (key === "branch.upstream") res.upstream = val;
      else if (key === "branch.ab") {
        const m = /^\+(\d+) -(\d+)$/.exec(val);
        if (m) {
          res.ahead = Number(m[1]);
          res.behind = Number(m[2]);
        }
      }
      continue;
    }
    const parts = t.split(" ");
    const kind = parts[0];
    if (kind === "1") {
      res.files.push({ path: parts.slice(8).join(" "), status: statusFromXY(parts[1] ?? "", false) });
    } else if (kind === "2") {
      const origPath = tokens[++i] ?? "";
      res.files.push({ path: parts.slice(9).join(" "), origPath, status: statusFromXY(parts[1] ?? "", true) });
    } else if (kind === "u") {
      res.files.push({ path: parts.slice(10).join(" "), status: "modified" });
    } else if (kind === "?") {
      res.files.push({ path: t.slice(2), status: "untracked" });
    }
    // "!" (ignored) entries are skipped.
  }
  return res;
}

export type NumstatEntry = { path: string; origPath?: string; added: number; removed: number };

/** Parse `git diff --numstat -z`. Binary files ("-") count as 0. */
export function parseNumstat(out: string): NumstatEntry[] {
  const entries: NumstatEntry[] = [];
  const tokens = out.split("\0");
  const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : 0);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    const t1 = t.indexOf("\t");
    const t2 = t1 === -1 ? -1 : t.indexOf("\t", t1 + 1);
    if (t2 === -1) continue;
    const added = num(t.slice(0, t1));
    const removed = num(t.slice(t1 + 1, t2));
    const p = t.slice(t2 + 1);
    if (p) entries.push({ path: p, added, removed });
    else {
      // Rename/copy: the two paths follow as their own NUL-terminated fields.
      const origPath = tokens[++i] ?? "";
      const newPath = tokens[++i] ?? "";
      entries.push({ path: newPath, origPath, added, removed });
    }
  }
  return entries;
}

/** Parse `gh pr view --json url,number,state`. Null when it is not a PR. */
export function parsePrView(out: string): GitPr | null {
  try {
    const j = JSON.parse(out) as { url?: unknown; number?: unknown; state?: unknown };
    if (typeof j.url === "string" && j.url && typeof j.number === "number" && typeof j.state === "string") {
      return { url: j.url, number: j.number, state: j.state };
    }
  } catch {
    // not JSON
  }
  return null;
}

/** The pull request URL in `gh pr create` output (stdout or an "already exists" error), or null. */
export function parsePrUrl(out: string): string | null {
  const all = out.match(/https?:\/\/[^\s"'<>]+\/pull\/\d+/g);
  return all?.[all.length - 1] ?? null;
}

/** Lines in a text buffer the way `git diff --numstat` counts them; 0 for binary (contains NUL). */
export function countLines(buf: Uint8Array): number {
  if (buf.length === 0) return 0;
  let n = 0;
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    if (c === 0) return 0;
    if (c === 10) n++;
  }
  return buf[buf.length - 1] === 10 ? n : n + 1;
}

/**
 * One short sentence from a failed git/gh run: git's own explanation when
 * there is one ("rejected: non-fast-forward"), else `fallback`.
 */
export function explainFailure(prefix: string, r: { stdout: string; stderr: string; timedOut?: boolean }): string {
  if (r.timedOut) return `${prefix}: timed out.`;
  const lines = `${r.stderr}\n${r.stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^hint:/i.test(l));
  const rejected = lines.map((l) => /!\s*\[(?:remote )?rejected\].*\(([^)]+)\)\s*$/.exec(l)).find(Boolean);
  if (rejected) return `${prefix}: rejected: ${rejected[1]}`;
  const pick = lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[lines.length - 1] ?? "";
  const clean = pick
    .replace(/^((fatal|error|remote|warning):\s*)+/i, "")
    // a remote URL can carry a token (https://user:token@host/...); never show it
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1")
    .trim();
  if (!clean) return `${prefix}.`;
  return `${prefix}: ${clean.length > 300 ? clean.slice(0, 299) + "…" : clean}`;
}

// ---------------------------------------------------------------- status

async function countUntracked(root: string, rel: string): Promise<number> {
  try {
    const abs = path.join(root, rel);
    const st = await fs.promises.lstat(abs);
    if (!st.isFile() || st.size > UNTRACKED_MAX_BYTES) return 0;
    return countLines(await fs.promises.readFile(abs));
  } catch {
    return 0;
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * `gh pr view` is a network call and status is polled every few seconds, so the
 * answer is kept per branch for a short while. An action on the repository
 * drops it (a PR may just have been opened).
 */
const PR_CACHE_MS = 60_000;
const prCache = new Map<string, { at: number; pr: GitPr | null }>();

/** Drop the cached pull-request lookup of a repository (after anything that may have changed it). */
export function forgetPr(root: string): void {
  for (const key of prCache.keys()) if (key.startsWith(root + "\0")) prCache.delete(key);
}

async function viewPr(gh: string, git: string, root: string, branch: string): Promise<GitPr | null> {
  const key = `${root}\0${branch}\0${gh}`;
  const hit = prCache.get(key);
  if (hit && Date.now() - hit.at < PR_CACHE_MS) return hit.pr;
  const remotes = await run(git, ["remote"], { cwd: root, env: READ_ENV });
  if (remotes.code !== 0 || !remotes.stdout.trim()) return null;
  const r = await run(gh, ["pr", "view", "--json", "url,number,state"], { cwd: root, timeoutMs: GH_VIEW_TIMEOUT_MS });
  const pr = r.code === 0 ? parsePrView(r.stdout) : null;
  prCache.set(key, { at: Date.now(), pr });
  return pr;
}

/**
 * Uncommitted changes against HEAD for the repository containing `cwd`.
 * Paths are relative to the repository root.
 */
export async function gitStatus(cwd: string, base?: string, deps: GitDeps = {}): Promise<GitStatus> {
  const git = deps.git ?? "git";
  const gh = deps.gh ?? "gh";
  const notRepo: GitStatus = { isRepo: false, files: [], added: 0, removed: 0 };
  const root = await topLevel(git, cwd);
  if (!root) return notRepo;

  const st = await run(git, ["status", "--porcelain=2", "--branch", "-z", "--untracked-files=all"], { cwd: root, env: READ_ENV });
  if (st.code !== 0) return notRepo;
  const parsed = parsePorcelainV2(st.stdout);

  const numstat = async (): Promise<NumstatEntry[]> => {
    const against = parsed.initial ? await headOrEmptyTree(git, root) : "HEAD";
    if (!against) return [];
    const r = await run(git, ["diff", "--numstat", "-z", "-M", against, "--"], { cwd: root, env: READ_ENV });
    return r.code === 0 ? parseNumstat(r.stdout) : [];
  };
  const wantPr = !parsed.initial && !parsed.detached && !!parsed.branch;
  const [stats, pr] = await Promise.all([numstat(), wantPr ? viewPr(gh, git, root, parsed.branch ?? "").catch(() => null) : Promise.resolve(null)]);

  const byPath = new Map<string, NumstatEntry>();
  for (const e of stats) byPath.set(e.path, e);

  const files = await mapLimit(parsed.files, 16, async (f): Promise<GitFile> => {
    if (f.status === "untracked") return { path: f.path, status: f.status, added: await countUntracked(root, f.path), removed: 0 };
    const direct = byPath.get(f.path);
    let added = direct?.added ?? 0;
    let removed = direct?.removed ?? 0;
    // A rename that the diff reported as delete + add: fold the old side in.
    if (f.origPath && !direct?.origPath) {
      const old = byPath.get(f.origPath);
      if (old) {
        added += old.added;
        removed += old.removed;
      }
    }
    return { path: f.path, status: f.status, added, removed };
  });

  const result: GitStatus = {
    isRepo: true,
    hasUpstream: !!parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    files,
    added: files.reduce((n, f) => n + f.added, 0),
    removed: files.reduce((n, f) => n + f.removed, 0),
    pr,
  };
  if (parsed.branch) result.branch = parsed.branch;
  if (base) result.base = base;
  return result;
}

// ---------------------------------------------------------------- diff

function inside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** Lexical check: a relative path that stays inside `root`. Returns it normalised, relative to `root`. */
export function validateRelPath(root: string, p: unknown): string {
  if (typeof p !== "string" || !p) throw new GitInputError("A file path is required.");
  if (p.includes("\0")) throw new GitInputError("The path is not valid.");
  if (path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p)) throw new GitInputError("The path must be relative to the working folder.");
  const abs = path.resolve(root, path.normalize(p));
  if (!inside(root, abs)) throw new GitInputError("The path must stay inside the working folder.");
  const rel = path.relative(root, abs);
  if (rel.split(path.sep)[0] === ".git") throw new GitInputError("The path is not valid.");
  return rel;
}

/** Reject paths that leave the repository through a symlinked folder. */
async function assertRealInside(root: string, rel: string): Promise<void> {
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(root);
  } catch {
    throw new GitInputError("The working folder no longer exists.");
  }
  let dir = path.dirname(path.join(realRoot, rel));
  for (;;) {
    try {
      const real = await fs.promises.realpath(dir);
      if (real !== realRoot && !inside(realRoot, real)) throw new GitInputError("The path must stay inside the working folder.");
      return;
    } catch (e) {
      if (e instanceof GitInputError) throw e;
      const up = path.dirname(dir);
      if (up === dir) return;
      dir = up;
    }
  }
}

function capDiff(diff: string, forceTruncated: boolean): { diff: string; truncated: boolean } {
  if (diff.length <= DIFF_CAP) return { diff, truncated: forceTruncated };
  let cut = diff.slice(0, DIFF_CAP);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { diff: cut, truncated: true };
}

/**
 * Unified diff of one path against HEAD (untracked files: against nothing).
 * `relPath` is relative to the repository root, as returned by `gitStatus`.
 * Throws `GitInputError` for a bad path or when `cwd` is not a repository.
 */
export async function gitDiff(cwd: string, relPath: string, deps: GitDeps = {}): Promise<{ diff: string; truncated: boolean }> {
  const git = deps.git ?? "git";
  validateRelPath(cwd, relPath);
  const root = await topLevel(git, cwd);
  if (!root) throw new GitInputError(MSG_NOT_REPO);
  const rel = validateRelPath(root, relPath);
  await assertRealInside(root, rel);

  const maxBuffer = 8 * 1024 * 1024;
  const against = await headOrEmptyTree(git, root);
  let tracked: Run | null = null;
  if (against) {
    tracked = await run(git, ["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", against, "--", rel], { cwd: root, env: READ_ENV, maxBuffer });
    if (tracked.overflow || (tracked.code === 0 && tracked.stdout)) return capDiff(tracked.stdout, tracked.overflow);
  }

  // Nothing against HEAD: an untracked file is diffed against nothing.
  const abs = path.join(root, rel);
  const st = await fs.promises.lstat(abs).catch(() => null);
  if (st?.isFile()) {
    const inIndex = await run(git, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", rel], { cwd: root, env: READ_ENV });
    if (inIndex.code !== 0) {
      const r = await run(git, ["diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", rel], { cwd: root, env: READ_ENV, maxBuffer });
      // Exit code 1 means "there are differences", which is the expected case.
      if (r.overflow || r.code === 0 || r.code === 1) return capDiff(r.stdout, r.overflow);
      throw new GitFailure(explainFailure("Could not read the diff", r));
    }
  }
  if (tracked && tracked.code !== 0) throw new GitFailure(explainFailure("Could not read the diff", tracked));
  return { diff: "", truncated: false };
}

// ---------------------------------------------------------------- actions

const STEPS: Record<GitAction, GitStepName[]> = {
  commit: ["commit"],
  push: ["push"],
  commit_push: ["commit", "push"],
  create_pr: ["pr"],
  commit_push_pr: ["commit", "push", "pr"],
};

type StepOutcome = { ok: boolean; message: string; prUrl?: string };

async function currentBranch(git: string, root: string): Promise<string | null> {
  const r = await run(git, ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
  const b = r.stdout.trim();
  return r.code === 0 && b ? b : null;
}

async function hasUpstream(git: string, root: string): Promise<boolean> {
  const r = await run(git, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { cwd: root });
  return r.code === 0 && !!r.stdout.trim();
}

async function commitStep(git: string, root: string, message: string | undefined): Promise<StepOutcome> {
  const st = await run(git, ["status", "--porcelain", "-z"], { cwd: root });
  if (st.code !== 0) return { ok: false, message: explainFailure("Commit failed", st) };
  if (!st.stdout) return { ok: true, message: "Nothing to commit" };
  const msg = (message ?? "").trim();
  if (!msg) return { ok: false, message: "Enter a commit message." };

  const add = await run(git, ["add", "-A"], { cwd: root });
  if (add.code !== 0) return { ok: false, message: explainFailure("Could not stage the changes", add) };
  const staged = await run(git, ["diff", "--cached", "--quiet"], { cwd: root });
  if (staged.code === 0) return { ok: true, message: "Nothing to commit" };

  const c = await run(git, ["commit", "-F", "-"], { cwd: root, input: msg + "\n", timeoutMs: PUSH_TIMEOUT_MS });
  if (c.code !== 0) {
    if (/nothing (added )?to commit/i.test(c.stdout + c.stderr)) return { ok: true, message: "Nothing to commit" };
    return { ok: false, message: explainFailure("Commit failed", c) };
  }
  const sha = await run(git, ["rev-parse", "--short", "HEAD"], { cwd: root });
  const short = sha.code === 0 ? sha.stdout.trim() : "";
  return { ok: true, message: short ? `Committed ${short}` : "Committed" };
}

async function pushStep(git: string, root: string): Promise<StepOutcome> {
  const branch = await currentBranch(git, root);
  if (!branch) return { ok: false, message: "Cannot push: HEAD is detached. Check out a branch first." };
  if (!(await hasHead(git, root))) return { ok: false, message: "Nothing to push: the branch has no commits yet." };

  let args = ["push"];
  if (!(await hasUpstream(git, root))) {
    const remotes = await run(git, ["remote"], { cwd: root });
    if (!remotes.stdout.split(/\r?\n/).includes("origin")) {
      return { ok: false, message: 'Cannot push: this repository has no remote named "origin".' };
    }
    args = ["push", "--set-upstream", "origin", branch];
  }
  const r = await run(git, args, { cwd: root, timeoutMs: PUSH_TIMEOUT_MS });
  if (r.code !== 0) return { ok: false, message: explainFailure("Push failed", r) };
  if (/Everything up-to-date/i.test(r.stderr + r.stdout)) return { ok: true, message: `${branch} is already up to date` };
  return { ok: true, message: `Pushed ${branch}` };
}

/** `base` only counts when it names a branch (a session started on a detached HEAD has a sha there). */
async function isBranchName(git: string, root: string, base: string): Promise<boolean> {
  if (!base || base.startsWith("-")) return false;
  for (const ref of [`refs/heads/${base}`, `refs/remotes/origin/${base}`]) {
    const r = await run(git, ["show-ref", "--verify", "--quiet", ref], { cwd: root });
    if (r.code === 0) return true;
  }
  return false;
}

async function prStep(git: string, gh: string, root: string, base: string | undefined): Promise<StepOutcome> {
  const version = await run(gh, ["--version"], { cwd: root, timeoutMs: GH_VIEW_TIMEOUT_MS });
  if (version.missing) return { ok: false, message: MSG_GH_MISSING };

  const branch = await currentBranch(git, root);
  if (!branch) return { ok: false, message: "Cannot open a pull request: HEAD is detached. Check out a branch first." };
  if (!(await hasUpstream(git, root))) return { ok: false, message: "Push the branch before opening a pull request." };

  const existing = await run(gh, ["pr", "view", "--json", "url,number,state"], { cwd: root, timeoutMs: GH_VIEW_TIMEOUT_MS * 3 });
  const pr = existing.code === 0 ? parsePrView(existing.stdout) : null;
  if (pr && pr.state.toUpperCase() === "OPEN") return { ok: true, message: `Pull request #${pr.number} is already open`, prUrl: pr.url };

  const args = ["pr", "create", "--fill"];
  if (base && base !== branch && (await isBranchName(git, root, base))) args.push("--base", base);
  const r = await run(gh, args, { cwd: root, timeoutMs: GH_CREATE_TIMEOUT_MS });
  if (r.missing) return { ok: false, message: MSG_GH_MISSING };
  if (r.code === 0) {
    const url = parsePrUrl(r.stdout);
    if (url) return { ok: true, message: "Pull request opened", prUrl: url };
    return { ok: false, message: "The pull request was created, but gh did not report its address." };
  }
  if (/already exists/i.test(r.stderr)) {
    const url = parsePrUrl(r.stderr);
    if (url) return { ok: true, message: "Pull request is already open", prUrl: url };
  }
  return { ok: false, message: explainFailure("Could not open the pull request", r) };
}

/**
 * Run the steps of `action` in order (commit → push → pr), stopping at the
 * first failure. Never throws for a git/gh failure; the step carries the reason.
 */
export async function gitAction(
  cwd: string,
  action: GitAction,
  opts: { message?: string; base?: string } = {},
  deps: GitDeps = {}
): Promise<GitActionResult> {
  const steps = STEPS[action];
  if (!steps) throw new GitInputError("Unknown git action.");
  const git = deps.git ?? "git";
  const gh = deps.gh ?? "gh";
  const result: GitActionResult = { ok: true, steps: [] };

  const root = await topLevel(git, cwd);
  if (!root) return { ok: false, steps: [{ step: steps[0] ?? "commit", ok: false, message: MSG_NOT_REPO }] };

  // One action at a time per repository: two commits racing on the same index
  // fail with a lock error that means nothing to the user.
  const prev = actionQueue.get(root) ?? Promise.resolve();
  let release = () => {};
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  actionQueue.set(root, tail);
  await prev;
  try {
    return await runSteps(git, gh, root, steps, opts, result);
  } finally {
    forgetPr(root);
    release();
    if (actionQueue.get(root) === tail) actionQueue.delete(root);
  }
}

const actionQueue = new Map<string, Promise<void>>();

async function runSteps(
  git: string,
  gh: string,
  root: string,
  steps: GitStepName[],
  opts: { message?: string; base?: string },
  result: GitActionResult
): Promise<GitActionResult> {
  for (const step of steps) {
    let out: StepOutcome;
    try {
      if (step === "commit") out = await commitStep(git, root, opts.message);
      else if (step === "push") out = await pushStep(git, root);
      else out = await prStep(git, gh, root, opts.base);
    } catch {
      out = { ok: false, message: `The ${step === "pr" ? "pull request" : step} step failed unexpectedly.` };
    }
    result.steps.push({ step, ok: out.ok, message: out.message });
    if (out.prUrl) result.prUrl = out.prUrl;
    if (!out.ok) {
      result.ok = false;
      break;
    }
  }
  return result;
}

// ---------------------------------------------------------------- HTTP glue

const ROUTES: Record<string, "GET" | "POST"> = {
  "/api/git/status": "GET",
  "/api/git/diff": "GET",
  "/api/git/action": "POST",
};

/**
 * Handle the `/api/git/*` routes. Returns null for any other path so the
 * caller can continue routing. Never throws.
 */
export async function handleGitRoute(
  method: string,
  pathname: string,
  query: URLSearchParams,
  body: unknown,
  meta: SessionMeta | undefined
): Promise<{ status: number; data: unknown } | null> {
  const expected = Object.prototype.hasOwnProperty.call(ROUTES, pathname) ? ROUTES[pathname] : undefined;
  if (!expected) return null;
  const fail = (status: number, error: string) => ({ status, data: { error } });
  if (method.toUpperCase() !== expected) return fail(405, "Method not allowed.");
  if (!meta) return fail(404, "Thread not found.");

  const cwd = meta.git?.worktree ?? meta.cwd;
  const base = meta.git?.base;
  try {
    if (pathname === "/api/git/status") return { status: 200, data: await gitStatus(cwd, base) };

    if (pathname === "/api/git/diff") {
      const p = query.get("path");
      if (!p) return fail(400, "A file path is required.");
      return { status: 200, data: await gitDiff(cwd, p) };
    }

    const b = (body && typeof body === "object" ? body : {}) as { action?: unknown; message?: unknown };
    if (typeof b.action !== "string" || !GIT_ACTIONS.includes(b.action as GitAction)) return fail(400, "Unknown git action.");
    if (b.message !== undefined && b.message !== null && typeof b.message !== "string") return fail(400, "The commit message must be text.");
    const message = typeof b.message === "string" ? b.message : undefined;
    return { status: 200, data: await gitAction(cwd, b.action as GitAction, { message, base }) };
  } catch (e) {
    if (e instanceof GitInputError) return fail(400, e.message);
    if (e instanceof GitFailure) return fail(500, e.message);
    return fail(500, "Git request failed. Try again.");
  }
}
