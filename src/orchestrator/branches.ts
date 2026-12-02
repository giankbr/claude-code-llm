/**
 * Local branches and worktrees of a thread's repository, and switching between
 * them (`GET /api/git/branches`, `POST /api/git/switch`). See CONTRACT.md,
 * "Branches".
 *
 * The list is one `git for-each-ref` plus one `git worktree list`. Switching
 * never forces or discards: git's own refusal (uncommitted changes, a branch
 * checked out elsewhere) comes back as `ok: false` with its reason, leaving the
 * tree as it was. A branch name is validated and can never be read as an option.
 */
import { explainFailure, GitInputError } from "./gitapi.ts";
import { READ_ENV, run, topLevel, type WorkspaceDeps } from "./wsproc.ts";

export type Branch = { name: string; current: boolean; upstream?: string; ahead?: number; behind?: number; lastCommit?: number };
export type Worktree = { path: string; branch?: string; main: boolean };
export type Branches = { isRepo: boolean; current?: string; branches: Branch[]; worktrees: Worktree[] };

const BRANCHES_MAX = 200;
// Fields separated by 0x1f; one branch per line.
const FORMAT = "%(HEAD)%1f%(refname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)";

export const MSG_BAD_NAME = "That branch name is not valid.";

/** Parse the `for-each-ref` output of `FORMAT`. Order is kept (caller sorts by date). */
export function parseBranches(out: string): Branch[] {
  const branches: Branch[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const parts = line.split("\x1f");
    const name = parts[1] ?? "";
    if (!name) continue;
    const upstream = parts[2] ?? "";
    const track = parts[3] ?? "";
    const b: Branch = { name, current: (parts[0] ?? "") === "*" };
    if (upstream) {
      b.upstream = upstream;
      if (track !== "[gone]") {
        const a = /ahead (\d+)/.exec(track);
        const be = /behind (\d+)/.exec(track);
        b.ahead = a ? Number(a[1]) : 0;
        b.behind = be ? Number(be[1]) : 0;
      }
    }
    const secs = Number(parts[4] ?? "");
    if (Number.isFinite(secs) && secs > 0) b.lastCommit = secs * 1000;
    branches.push(b);
  }
  return branches;
}

/** Parse `git worktree list --porcelain`. The main working tree is listed first. */
export function parseWorktrees(out: string): Worktree[] {
  const list: Worktree[] = [];
  let cur: Worktree | null = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) list.push(cur);
      cur = { path: line.slice("worktree ".length), main: false };
    } else if (line.startsWith("branch ") && cur) {
      cur.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
    // "HEAD <sha>", "detached", "bare", blank lines: nothing to keep
  }
  if (cur) list.push(cur);
  if (list[0]) list[0].main = true;
  return list;
}

/** `GET /api/git/branches`: local branches (most recent commit first) and the worktrees. */
export async function listBranches(cwd: string, deps: WorkspaceDeps = {}): Promise<Branches> {
  const git = deps.git ?? "git";
  const root = await topLevel(git, cwd);
  if (!root) return { isRepo: false, branches: [], worktrees: [] };
  const [refs, wt] = await Promise.all([
    run(git, ["for-each-ref", "--sort=-committerdate", `--count=${BRANCHES_MAX}`, `--format=${FORMAT}`, "refs/heads"], { cwd: root, env: READ_ENV }),
    run(git, ["worktree", "list", "--porcelain"], { cwd: root, env: READ_ENV }),
  ]);
  const branches = refs.code === 0 ? parseBranches(refs.stdout) : [];
  const worktrees = wt.code === 0 ? parseWorktrees(wt.stdout) : [];
  const result: Branches = { isRepo: true, branches, worktrees };
  const current = branches.find((b) => b.current)?.name;
  if (current) result.current = current;
  return result;
}

/**
 * `POST /api/git/switch`: `git switch <branch>` (or `-c` with `create`), never
 * with a force or discard flag. git's refusal comes back as `ok: false`.
 */
export async function switchBranch(cwd: string, branch: unknown, create: boolean, deps: WorkspaceDeps = {}): Promise<{ ok: boolean; message: string }> {
  const git = deps.git ?? "git";
  const root = await topLevel(git, cwd);
  if (!root) return { ok: false, message: "Not a git repository." };
  // A leading dash would be read as an option; refuse it before git sees it.
  if (typeof branch !== "string" || !branch || branch.startsWith("-")) return { ok: false, message: MSG_BAD_NAME };
  const check = await run(git, ["check-ref-format", "--branch", branch], { cwd: root, env: READ_ENV });
  if (check.code !== 0) return { ok: false, message: MSG_BAD_NAME };
  const args = create ? ["switch", "-c", branch] : ["switch", branch];
  const r = await run(git, args, { cwd: root });
  if (r.code !== 0) return { ok: false, message: explainFailure(create ? "Could not create the branch" : "Could not switch branch", r) };
  return { ok: true, message: create ? `Created and switched to ${branch}.` : `Switched to ${branch}.` };
}
