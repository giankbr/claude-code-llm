/**
 * Shared plumbing of the workspace routes (see `workspace.ts`): the process
 * runner and the check that keeps a request path inside the working folder.
 *
 * Everything is async (`execFile`, never a shell string).
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GitInputError } from "./gitapi.ts";
import type { OpenDeps } from "./openapp.ts";

/** Binaries to run. Tests point them at fakes; defaults come from PATH. */
export type WorkspaceDeps = { git?: string; gh?: string; open?: OpenDeps };

/** A file or folder that is not there. Maps to HTTP 404. */
export class WorkspaceNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceNotFound";
  }
}

export type Run = {
  /** Exit code; null when the process did not run or was killed. */
  code: number | null;
  out: Buffer;
  /** `out` as UTF-8 text. */
  stdout: string;
  stderr: string;
  /** The binary was not found. */
  missing: boolean;
  /** Killed by the timeout or by the abort signal. */
  timedOut: boolean;
  /** Output was larger than maxBuffer. */
  overflow: boolean;
};

export type RunOptions = {
  cwd: string;
  input?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
};

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Variables that would point git at another repository, index or work tree.
 * The server may have been started from inside a git hook or alias; none of
 * them may leak into the commands run here.
 */
const GIT_REDIRECTS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

function childEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of GIT_REDIRECTS) delete env[k];
  return { ...env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", NO_COLOR: "1", LC_ALL: "C", ...extra };
}

/** Run `bin args` and resolve with what happened. Never rejects. */
export function run(bin: string, args: string[], opts: RunOptions): Promise<Run> {
  return new Promise((resolve) => {
    const done = (r: Partial<Run>) => {
      const out = r.out ?? Buffer.alloc(0);
      resolve({ code: null, stderr: "", missing: false, timedOut: false, overflow: false, ...r, out, stdout: out.toString("utf8") });
    };
    if (opts.signal?.aborted) return done({ timedOut: true });
    let child: ReturnType<typeof execFile>;
    try {
      child = execFile(
        bin,
        args,
        {
          cwd: opts.cwd,
          encoding: "buffer",
          timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
          windowsHide: true,
          env: childEnv(opts.env),
          signal: opts.signal,
        },
        (err, stdout, stderr) => {
          const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ""));
          const errOut = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? "");
          if (!err) return done({ code: 0, out, stderr: errOut });
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          // A missing cwd also reports ENOENT; only call the binary missing when the folder is there.
          const missing = e.code === "ENOENT" && fs.existsSync(opts.cwd);
          const overflow = e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          const aborted = e.name === "AbortError" || e.code === "ABORT_ERR" || !!opts.signal?.aborted;
          const timedOut = !overflow && (!!e.killed || aborted);
          done({ code: typeof e.code === "number" ? e.code : null, out, stderr: errOut, missing, timedOut, overflow });
        }
      );
    } catch {
      return done({ missing: !fs.existsSync(bin) && fs.existsSync(opts.cwd) });
    }
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.input ?? "");
  });
}

export const READ_ENV = { GIT_OPTIONAL_LOCKS: "0" };

/** Root of the repository containing `cwd`, or null (not a repository, git missing, folder gone). */
export async function topLevel(git: string, cwd: string, signal?: AbortSignal): Promise<string | null> {
  const r = await run(git, ["rev-parse", "--show-toplevel"], { cwd, env: READ_ENV, signal });
  const out = r.stdout.replace(/\r?\n$/, "");
  return r.code === 0 && out ? out : null;
}

export async function hasHead(git: string, root: string, signal?: AbortSignal): Promise<boolean> {
  const r = await run(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: root, env: READ_ENV, signal });
  return r.code === 0;
}

export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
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

// ---------------------------------------------------------------- paths

export function inside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

const MSG_OUTSIDE = "The path must stay inside the working folder.";

function hasGitDir(rel: string): boolean {
  return rel.split(path.sep).some((part) => part.toLowerCase() === ".git");
}

export type Resolved = {
  /** The working folder with symlinks resolved. */
  realRoot: string;
  /** The requested path relative to the working folder, `/`-separated; "" for the folder itself. */
  rel: string;
  /** Where it really is, symlinks resolved; inside `realRoot`. */
  real: string;
};

/**
 * Check a request path: relative to `folder`, inside it (also after symlinks
 * are followed), not in `.git`, and existing. Throws `GitInputError` (400) or
 * `WorkspaceNotFound` (404).
 */
export async function resolveInFolder(folder: string, p: unknown, opts: { allowRoot?: boolean; what?: string } = {}): Promise<Resolved> {
  const what = opts.what ?? "File";
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(folder);
  } catch {
    throw new GitInputError("The working folder no longer exists.");
  }
  if (p === undefined || p === null || p === "") {
    if (opts.allowRoot) return { realRoot, rel: "", real: realRoot };
    throw new GitInputError("A file path is required.");
  }
  if (typeof p !== "string") throw new GitInputError("The path must be text.");
  if (p.includes("\0") || p.length > 4096) throw new GitInputError("The path is not valid.");
  if (path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\")) {
    throw new GitInputError("The path must be relative to the working folder.");
  }
  const abs = path.resolve(realRoot, path.normalize(p));
  if (abs === realRoot) {
    if (opts.allowRoot) return { realRoot, rel: "", real: realRoot };
    throw new GitInputError("A file path is required.");
  }
  if (!inside(realRoot, abs)) throw new GitInputError(MSG_OUTSIDE);
  const relNative = path.relative(realRoot, abs);
  if (hasGitDir(relNative)) throw new GitInputError("The path is not valid.");
  let real: string;
  try {
    real = await fs.promises.realpath(abs);
  } catch (e) {
    // A link that points nowhere, or a path through a file, is "not found" too; but never tell
    // apart what lies outside: check the nearest folder that does exist.
    await assertParentInside(realRoot, abs);
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") throw new GitInputError(`${what} cannot be read: permission denied.`);
    throw new WorkspaceNotFound(`${what} not found.`);
  }
  if (real !== realRoot && !inside(realRoot, real)) throw new GitInputError(MSG_OUTSIDE);
  if (real !== realRoot && hasGitDir(path.relative(realRoot, real))) throw new GitInputError("The path is not valid.");
  if (real === realRoot && !opts.allowRoot) throw new GitInputError("A file path is required.");
  return { realRoot, rel: relNative.split(path.sep).join("/"), real };
}

async function assertParentInside(realRoot: string, abs: string): Promise<void> {
  let dir = path.dirname(abs);
  for (;;) {
    let real: string;
    try {
      real = await fs.promises.realpath(dir);
    } catch {
      const up = path.dirname(dir);
      if (up === dir) return;
      dir = up;
      continue;
    }
    if (real !== realRoot && !inside(realRoot, real)) throw new GitInputError(MSG_OUTSIDE);
    return;
  }
}

export type ResolvedWrite = {
  /** The working folder with symlinks resolved. */
  realRoot: string;
  /** The requested path relative to the working folder, `/`-separated. */
  rel: string;
  /** Where the bytes go, symlinks resolved (an existing file through a link resolves to its target). */
  real: string;
  /** The file is already there. */
  existed: boolean;
};

/**
 * Check a request path for a write: relative to `folder`, inside it (also after
 * symlinks are followed), not in `.git`. The file need not exist, but its parent
 * folder must, and must itself stay inside. Throws `GitInputError` (400) or
 * `WorkspaceNotFound` (404, parent folder missing).
 */
export async function resolveForWrite(folder: string, p: unknown): Promise<ResolvedWrite> {
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(folder);
  } catch {
    throw new GitInputError("The working folder no longer exists.");
  }
  if (p === undefined || p === null || p === "") throw new GitInputError("A file path is required.");
  if (typeof p !== "string") throw new GitInputError("The path must be text.");
  if (p.includes("\0") || p.length > 4096) throw new GitInputError("The path is not valid.");
  if (path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\")) {
    throw new GitInputError("The path must be relative to the working folder.");
  }
  const abs = path.resolve(realRoot, path.normalize(p));
  if (abs === realRoot) throw new GitInputError("A file path is required.");
  if (!inside(realRoot, abs)) throw new GitInputError(MSG_OUTSIDE);
  const relNative = path.relative(realRoot, abs);
  if (hasGitDir(relNative)) throw new GitInputError("The path is not valid.");
  const rel = relNative.split(path.sep).join("/");

  let real: string;
  try {
    real = await fs.promises.realpath(abs);
  } catch {
    // Not there yet: the parent folder must exist and stay inside.
    const parent = path.dirname(abs);
    let realParent: string;
    try {
      realParent = await fs.promises.realpath(parent);
    } catch {
      await assertParentInside(realRoot, abs);
      throw new WorkspaceNotFound("Folder not found.");
    }
    if (realParent !== realRoot && !inside(realRoot, realParent)) throw new GitInputError(MSG_OUTSIDE);
    if (realParent !== realRoot && hasGitDir(path.relative(realRoot, realParent))) throw new GitInputError("The path is not valid.");
    return { realRoot, rel, real: path.join(realParent, path.basename(abs)), existed: false };
  }
  if (real !== realRoot && !inside(realRoot, real)) throw new GitInputError(MSG_OUTSIDE);
  if (real !== realRoot && hasGitDir(path.relative(realRoot, real))) throw new GitInputError("The path is not valid.");
  if (real === realRoot) throw new GitInputError("A file path is required.");
  return { realRoot, rel, real, existed: true };
}
