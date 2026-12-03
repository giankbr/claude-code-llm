import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { GitInputError } from "./gitapi.ts";
import type { OpenDeps } from "./openapp.ts";

export type WorkspaceDeps = { git?: string; gh?: string; open?: OpenDeps };

export class WorkspaceNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceNotFound";
  }
}

export type Run = {
  code: number | null;
  out: Buffer;
  stdout: string;
  stderr: string;
  missing: boolean;
  timedOut: boolean;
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

export function inside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

const MSG_OUTSIDE = "The path must stay inside the working folder.";

function hasGitDir(rel: string): boolean {
  return rel.split(path.sep).some((part) => part.toLowerCase() === ".git");
}

export type Resolved = {
  realRoot: string;
  rel: string;
  real: string;
};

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
  realRoot: string;
  rel: string;
  real: string;
  existed: boolean;
};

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
