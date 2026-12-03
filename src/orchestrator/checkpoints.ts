import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { explainFailure, GitInputError } from "./gitapi.ts";
import { hasHead, mapLimit, READ_ENV, run, topLevel, type Run, type WorkspaceDeps } from "./wsproc.ts";

export type Checkpoint = { id: string; turn: number; ts: number; label: string; files: number };

export type RestoreResult = { ok: boolean; message: string; restored: number; removed: number };

export const CHECKPOINTS_KEPT = 50;
export const LABEL_MAX = 120;
const REF_ROOT = "refs/maestro/checkpoints";
const TAKE_LIMIT_MS = 5_000;
const PRE_RESTORE_LIMIT_MS = 60_000;
const LIST_SNAPSHOT_LIMIT_MS = 15_000;
const CHECKOUT_TIMEOUT_MS = 120_000;
const MESSAGE_PREFIX = "maestro checkpoint ";
const GITLINK = "160000";

const GIT_SAFE = ["-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", "-c", "advice.addEmbeddedRepo=false"];

const IDENTITY = {
  GIT_AUTHOR_NAME: "podyum",
  GIT_AUTHOR_EMAIL: "podyum@localhost",
  GIT_COMMITTER_NAME: "podyum",
  GIT_COMMITTER_EMAIL: "podyum@localhost",
};

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const CHECKPOINT_ID = /^[1-9]\d{0,8}$/;

export function isSessionId(id: unknown): id is string {
  return typeof id === "string" && SESSION_ID.test(id);
}

class CheckpointError extends Error {}

type Stored = { n: number; ref: string; sha: string; turn: number; ts: number; label: string };

const locks = new Map<string, Promise<void>>();

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release = () => {};
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  locks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

function why(prefix: string, r: Run): string {
  return explainFailure(prefix, r);
}

async function withTempIndex<T>(fn: (indexFile: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "podyum-index-"));
  try {
    return await fn(path.join(dir, "index"));
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function snapshotTree(git: string, root: string, signal?: AbortSignal, timeoutMs = PRE_RESTORE_LIMIT_MS): Promise<string> {
  return withTempIndex(async (indexFile) => {
    const real = await run(git, ["rev-parse", "--git-path", "index"], { cwd: root, env: READ_ENV, signal });
    const realIndex = real.code === 0 ? real.stdout.replace(/\r?\n$/, "") : "";
    if (realIndex) await fs.promises.copyFile(path.resolve(root, realIndex), indexFile).catch(() => {});
    const env = { GIT_INDEX_FILE: indexFile };
    const add = await run(git, [...GIT_SAFE, "add", "-A"], { cwd: root, env, signal, timeoutMs });
    if (add.code !== 0) throw new CheckpointError(why("Could not read the working tree", add));
    const tree = await run(git, [...GIT_SAFE, "write-tree"], { cwd: root, env, signal, timeoutMs });
    const sha = tree.stdout.trim();
    if (tree.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw new CheckpointError(why("Could not save the working tree", tree));
    return sha;
  });
}

export function cleanLabel(label: unknown): string {
  const one = (typeof label === "string" ? label : "").replace(/\s+/g, " ").trim();
  if (one.length <= LABEL_MAX) return one;
  let cut = one.slice(0, LABEL_MAX - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut + "…";
}

export function parseCheckpointRefs(out: string, sessionId: string): Stored[] {
  const prefix = `${REF_ROOT}/${sessionId}/`;
  const list: Stored[] = [];
  for (const raw of out.split("\x1e")) {
    const rec = raw.replace(/^[\r\n]+/, "");
    if (!rec) continue;
    const [ref = "", sha = "", message = ""] = rec.split("\0");
    if (!ref.startsWith(prefix) || !/^[0-9a-f]{40,64}$/.test(sha)) continue;
    const id = ref.slice(prefix.length);
    if (!CHECKPOINT_ID.test(id)) continue;
    let turn = 0;
    let ts = 0;
    let label = "";
    const line = message.split("\n")[0] ?? "";
    if (line.startsWith(MESSAGE_PREFIX)) {
      try {
        const j = JSON.parse(line.slice(MESSAGE_PREFIX.length)) as { turn?: unknown; ts?: unknown; label?: unknown };
        if (typeof j.turn === "number" && Number.isFinite(j.turn)) turn = j.turn;
        if (typeof j.ts === "number" && Number.isFinite(j.ts)) ts = j.ts;
        if (typeof j.label === "string") label = j.label;
      } catch {
      }
    }
    list.push({ n: Number(id), ref, sha, turn, ts, label });
  }
  return list.sort((a, b) => a.n - b.n);
}

async function listRefs(git: string, root: string, sessionId: string, signal?: AbortSignal): Promise<Stored[]> {
  const r = await run(git, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(contents)%1e", `${REF_ROOT}/${sessionId}/`], {
    cwd: root,
    env: READ_ENV,
    signal,
  });
  if (r.code !== 0) throw new CheckpointError(why("Could not list the checkpoints", r));
  return parseCheckpointRefs(r.stdout, sessionId);
}

async function deleteRefs(git: string, root: string, refs: string[], signal?: AbortSignal): Promise<boolean> {
  if (refs.length === 0) return true;
  const r = await run(git, ["update-ref", "--stdin"], { cwd: root, input: refs.map((ref) => `delete ${ref}\n`).join(""), signal });
  return r.code === 0;
}

async function createCheckpoint(
  git: string,
  root: string,
  sessionId: string,
  info: { turn: number; label: string },
  signal: AbortSignal | undefined,
  timeoutMs: number
): Promise<Stored & { tree: string }> {
  const tree = await snapshotTree(git, root, signal, timeoutMs);
  const args = [...GIT_SAFE, "commit-tree", "--no-gpg-sign", tree];
  if (await hasHead(git, root, signal)) {
    const head = await run(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: root, env: READ_ENV, signal });
    const parent = head.stdout.trim();
    if (head.code === 0 && /^[0-9a-f]{40,64}$/.test(parent)) args.push("-p", parent);
  }
  const ts = Date.now();
  const label = cleanLabel(info.label);
  const message = MESSAGE_PREFIX + JSON.stringify({ turn: info.turn, ts, label }) + "\n";
  const commit = await run(git, args, { cwd: root, input: message, env: IDENTITY, signal });
  const sha = commit.stdout.trim();
  if (commit.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) throw new CheckpointError(why("Could not save the checkpoint", commit));

  const existing = await listRefs(git, root, sessionId, signal);
  const n = (existing[existing.length - 1]?.n ?? 0) + 1;
  const ref = `${REF_ROOT}/${sessionId}/${n}`;
  const set = await run(git, ["update-ref", ref, sha, ""], { cwd: root, signal });
  if (set.code !== 0) throw new CheckpointError(why("Could not save the checkpoint", set));

  const extra = existing.length + 1 - CHECKPOINTS_KEPT;
  if (extra > 0) await deleteRefs(git, root, existing.slice(0, extra).map((c) => c.ref), signal);
  return { n, ref, sha, turn: info.turn, ts, label, tree };
}

export async function takeCheckpointWith(
  deps: WorkspaceDeps & { limitMs?: number },
  cwd: string,
  sessionId: string,
  turn: number,
  label: string
): Promise<boolean> {
  if (!isSessionId(sessionId) || typeof cwd !== "string" || !cwd) return false;
  const git = deps.git ?? "git";
  const limitMs = deps.limitMs ?? TAKE_LIMIT_MS;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve(false);
    }, limitMs);
  });
  const work = (async () => {
    const root = await topLevel(git, cwd, abort.signal);
    if (!root) return false;
    return withLock(root, async () => {
      if (abort.signal.aborted) return false;
      await createCheckpoint(git, root, sessionId, { turn: Number.isInteger(turn) && turn >= 0 ? turn : 0, label }, abort.signal, limitMs);
      return true;
    });
  })().catch(() => false);
  try {
    return await Promise.race([work, deadline]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function takeCheckpoint(cwd: string, sessionId: string, turn: number, label: string): Promise<void> {
  await takeCheckpointWith({}, cwd, sessionId, turn, label);
}

export async function dropCheckpointsWith(deps: WorkspaceDeps, cwd: string, sessionId: string): Promise<void> {
  try {
    if (!isSessionId(sessionId) || typeof cwd !== "string" || !cwd) return;
    const git = deps.git ?? "git";
    const root = await topLevel(git, cwd);
    if (!root) return;
    await withLock(root, async () => {
      const refs = await listRefs(git, root, sessionId);
      await deleteRefs(git, root, refs.map((c) => c.ref));
    });
  } catch {
  }
}

export async function dropCheckpoints(cwd: string, sessionId: string): Promise<void> {
  await dropCheckpointsWith({}, cwd, sessionId);
}

type Change = { path: string; status: string; oldMode: string; newMode: string };

export function parseRawDiff(out: string): Change[] {
  const changes: Change[] = [];
  const tokens = out.split("\0");
  for (let i = 0; i + 1 < tokens.length; i++) {
    const head = tokens[i] ?? "";
    if (!head.startsWith(":")) continue;
    const f = head.slice(1).split(" ");
    const p = tokens[++i] ?? "";
    if (f.length < 5 || !p) continue;
    changes.push({ path: p, status: (f[4] ?? "").charAt(0), oldMode: f[0] ?? "", newMode: f[1] ?? "" });
  }
  return changes;
}

async function diffTrees(git: string, root: string, from: string, to: string): Promise<Change[] | null> {
  const r = await run(git, ["diff-tree", "-r", "-z", "--no-renames", from, to], { cwd: root, env: READ_ENV, maxBuffer: 256 * 1024 * 1024 });
  return r.code === 0 ? parseRawDiff(r.stdout) : null;
}

export async function listCheckpoints(cwd: string, sessionId: string, deps: WorkspaceDeps = {}): Promise<Checkpoint[]> {
  if (!isSessionId(sessionId)) return [];
  const git = deps.git ?? "git";
  const root = await topLevel(git, cwd);
  if (!root) return [];
  let stored: Stored[];
  try {
    stored = await listRefs(git, root, sessionId);
  } catch {
    return [];
  }
  if (stored.length === 0) return [];
  const now = await snapshotTree(git, root, AbortSignal.timeout(LIST_SNAPSHOT_LIMIT_MS), LIST_SNAPSHOT_LIMIT_MS).catch(() => null);
  const counts = await mapLimit(stored, 8, async (c) => {
    if (!now) return 0;
    const changes = await diffTrees(git, root, c.sha, now);
    return changes ? changes.length : 0;
  });
  return stored
    .map((c, i): Checkpoint => ({ id: String(c.n), turn: c.turn, ts: c.ts, label: c.label, files: counts[i] ?? 0 }))
    .reverse();
}

type Plan = { deletes: string[]; writes: string[]; skipped: Set<string> };

function safeTreePath(p: string): boolean {
  if (!p || p.includes("\0") || p.startsWith("/") || p.includes("\\")) return false;
  return p.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

const inode = (st: fs.Stats): string => `${st.dev}:${st.ino}`;

async function planRestore(root: string, changes: Change[]): Promise<Plan> {
  const plan: Plan = { deletes: [], writes: [], skipped: new Set() };
  const stats = new Map<string, fs.Stats | null>();
  const lstat = async (rel: string): Promise<fs.Stats | null> => {
    if (stats.has(rel)) return stats.get(rel) ?? null;
    const st = await fs.promises.lstat(path.join(root, ...rel.split("/"))).catch(() => null);
    stats.set(rel, st);
    return st;
  };
  const blocker = async (rel: string): Promise<"clear" | "absent" | fs.Stats> => {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const st = await lstat(parts.slice(0, i).join("/"));
      if (!st) return "absent";
      if (!st.isDirectory()) return st;
    }
    return "clear";
  };

  const goingAway = new Set<string>();
  for (const c of changes) {
    if (c.status !== "A") continue;
    if (c.oldMode === GITLINK || c.newMode === GITLINK || !safeTreePath(c.path)) {
      plan.skipped.add(c.path);
      continue;
    }
    const way = await blocker(c.path);
    if (way === "absent") continue;
    if (way !== "clear") {
      plan.skipped.add(c.path);
      continue;
    }
    const st = await lstat(c.path);
    if (!st) continue;
    if (st.isDirectory()) {
      plan.skipped.add(c.path);
      continue;
    }
    plan.deletes.push(c.path);
    goingAway.add(inode(st));
  }

  for (const c of changes) {
    if (c.status === "A") continue;
    if (c.oldMode === GITLINK || c.newMode === GITLINK || !safeTreePath(c.path) || !["D", "M", "T"].includes(c.status)) {
      plan.skipped.add(c.path);
      continue;
    }
    const way = await blocker(c.path);
    if (typeof way === "object" && !goingAway.has(inode(way))) {
      plan.skipped.add(c.path);
      continue;
    }
    const st = way === "clear" ? await lstat(c.path) : null;
    if (st) {
      const expected = c.status === "D" ? goingAway.has(inode(st)) : !st.isDirectory();
      if (!expected) {
        plan.skipped.add(c.path);
        continue;
      }
    }
    plan.writes.push(c.path);
  }
  return plan;
}

async function pruneEmptyDirs(root: string, rel: string): Promise<void> {
  const parts = rel.split("/");
  for (let i = parts.length - 1; i >= 1; i--) {
    try {
      await fs.promises.rmdir(path.join(root, ...parts.slice(0, i)));
    } catch {
      return;
    }
  }
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export async function restoreCheckpoint(cwd: string, sessionId: string, checkpointId: unknown, deps: WorkspaceDeps = {}): Promise<RestoreResult> {
  if (!isSessionId(sessionId)) throw new GitInputError("This thread cannot have checkpoints.");
  if (typeof checkpointId !== "string" || !CHECKPOINT_ID.test(checkpointId)) throw new GitInputError("A checkpoint id is required.");
  const git = deps.git ?? "git";
  const nothing = (message: string): RestoreResult => ({ ok: false, message, restored: 0, removed: 0 });
  const root = await topLevel(git, cwd);
  if (!root) return nothing("Checkpoints need a git repository.");

  return withLock(root, async (): Promise<RestoreResult> => {
    let stored: Stored[];
    try {
      stored = await listRefs(git, root, sessionId);
    } catch (e) {
      return nothing(e instanceof Error && e.message ? e.message : "Could not list the checkpoints.");
    }
    const target = stored.find((c) => String(c.n) === checkpointId);
    if (!target) return nothing("Checkpoint not found. Only the latest 50 of a thread are kept.");

    let before: Stored & { tree: string };
    try {
      const turn = stored[stored.length - 1]?.turn ?? target.turn;
      before = await createCheckpoint(
        git,
        root,
        sessionId,
        { turn, label: `Before restoring checkpoint ${target.n}` },
        AbortSignal.timeout(PRE_RESTORE_LIMIT_MS),
        PRE_RESTORE_LIMIT_MS
      );
    } catch (e) {
      const reason = e instanceof CheckpointError && e.message ? e.message : "it took too long or git failed.";
      return nothing(`Nothing was changed: the current state could not be saved first (${reason.replace(/\.$/, "")}).`);
    }

    const changes = await diffTrees(git, root, target.sha, before.tree);
    if (!changes) return nothing("Nothing was changed: the checkpoint could not be compared with the folder.");
    if (changes.length === 0) {
      await deleteRefs(git, root, [before.ref]);
      return { ok: true, message: "Nothing to restore: the folder already matches this checkpoint.", restored: 0, removed: 0 };
    }
    let plan: Plan;
    try {
      plan = await planRestore(root, changes);
    } catch {
      return nothing("Nothing was changed: the folder could not be read.");
    }

    const undo = `Checkpoint ${before.n} ("${before.label}") holds the state from before; restore it to go back.`;
    let removed = 0;
    for (const rel of plan.deletes) {
      try {
        await fs.promises.unlink(path.join(root, ...rel.split("/")));
        removed++;
        await pruneEmptyDirs(root, rel);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        return {
          ok: false,
          message: `The restore stopped part-way: ${rel} could not be removed. The folder may be partly restored. ${undo}`,
          restored: 0,
          removed,
        };
      }
    }
    if (plan.writes.length > 0) {
      const failure = await withTempIndex(async (indexFile): Promise<Run | null> => {
        const env = { GIT_INDEX_FILE: indexFile };
        const read = await run(git, [...GIT_SAFE, "read-tree", target.sha], { cwd: root, env });
        if (read.code !== 0) return read;
        const out = await run(git, [...GIT_SAFE, "checkout-index", "-f", "-z", "--stdin"], {
          cwd: root,
          env,
          input: plan.writes.join("\0") + "\0",
          timeoutMs: CHECKOUT_TIMEOUT_MS,
        });
        return out.code === 0 ? null : out;
      }).catch((): Run | "error" => "error");
      if (failure) {
        const reason = failure === "error" ? "The files could not be written" : why("The files could not be written", failure).replace(/\.$/, "");
        return { ok: false, message: `The restore stopped part-way: ${reason}. The folder may be partly restored. ${undo}`, restored: 0, removed };
      }
    }
    const restored = plan.writes.length;

    const after = await snapshotTree(git, root, AbortSignal.timeout(PRE_RESTORE_LIMIT_MS)).catch(() => null);
    const left = after ? await diffTrees(git, root, target.sha, after) : null;
    const unexpected = (left ?? []).filter((c) => !plan.skipped.has(c.path) && c.oldMode !== GITLINK && c.newMode !== GITLINK);
    if (unexpected.length > 0) {
      return {
        ok: false,
        message: `The restore is incomplete: ${plural(unexpected.length, "file")} still differ from the checkpoint (something else may be changing the folder). ${undo}`,
        restored,
        removed,
      };
    }
    let message = `Restored checkpoint ${target.n}: ${plural(restored, "file")} written, ${removed} removed.`;
    if (plan.skipped.size > 0) message += ` ${plural(plan.skipped.size, "path")} left alone (ignored files, submodules or links in the way).`;
    return { ok: true, message, restored, removed };
  });
}
