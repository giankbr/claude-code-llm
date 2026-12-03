import { execFileSync } from "node:child_process";
import path from "node:path";
import { STATE_DIR } from "./paths.ts";
import type { GitInfo } from "./protocol.ts";

/** Where per-session worktrees live, off the main working tree. */
export const WORKTREE_DIR = path.join(STATE_DIR, "worktrees");

type GitResult = { ok: boolean; out: string; err: string };

/** Run git in `cwd`, never throwing — callers inspect `ok`. */
export function git(cwd: string, args: string[]): GitResult {
  try {
    const out = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out: out.trim(), err: "" };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, out: (err.stdout || "").trim(), err: (err.stderr || String(e)).trim() };
  }
}

export function repoRoot(cwd: string): string | null {
  const r = git(cwd, ["rev-parse", "--show-toplevel"]);
  return r.ok ? r.out : null;
}

/** Current branch name, or the commit sha when HEAD is detached. */
export function currentRef(repo: string): string {
  const b = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (b.ok && b.out && b.out !== "HEAD") return b.out;
  return git(repo, ["rev-parse", "HEAD"]).out || "HEAD";
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "agent";
}

/**
 * Create a dedicated worktree + branch for a session and return its git info.
 * Branch: podyum/<name?>-<id>. Base: the repo's current ref.
 */
export function createWorktree(repo: string, id: string, name?: string): GitInfo {
  const base = currentRef(repo);
  const branch = `podyum/${name ? `${slug(name)}-${id}` : id}`;
  const worktree = path.join(WORKTREE_DIR, `${path.basename(repo)}-${id}`);
  const r = git(repo, ["worktree", "add", "-b", branch, worktree, base]);
  if (!r.ok) throw new Error(`git worktree add failed: ${r.err || r.out}`);
  return { repo, branch, worktree, base };
}

/** Remove a session's worktree (keeps the branch and its commits). */
export function removeWorktree(info: GitInfo): GitResult {
  return git(info.repo, ["worktree", "remove", "--force", info.worktree]);
}

/** Short status + diffstat of a session's worktree against its base. */
export function diffSummary(info: GitInfo): string {
  const status = git(info.worktree, ["status", "--short"]);
  const stat = git(info.worktree, ["--no-pager", "diff", "--stat", info.base]);
  const parts: string[] = [];
  parts.push(status.out ? status.out : "(working tree clean)");
  if (stat.out) parts.push("\n" + stat.out);
  return parts.join("\n");
}

/** Stage everything and commit; auto-message when none is given. */
export function commitAll(info: GitInfo, message?: string): GitResult {
  const add = git(info.worktree, ["add", "-A"]);
  if (!add.ok) return add;
  const msg = message || `podyum: changes on ${info.branch.replace(/^(podyum|maestro)\//, "")}`;
  return git(info.worktree, ["commit", "-m", msg]);
}

export function pushBranch(info: GitInfo): GitResult {
  return git(info.worktree, ["push", "-u", "origin", info.branch]);
}

/** Open a PR with the GitHub CLI, auto-filling title/body from commits. */
export function openPr(info: GitInfo): GitResult {
  try {
    const out = execFileSync(
      "gh",
      ["pr", "create", "--head", info.branch, "--base", info.base, "--fill"],
      { cwd: info.worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    return { ok: true, out: out.trim(), err: "" };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, out: (err.stdout || "").trim(), err: (err.stderr || String(e)).trim() };
  }
}
