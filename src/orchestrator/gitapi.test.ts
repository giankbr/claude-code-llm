import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  countLines,
  explainFailure,
  gitAction,
  gitDiff,
  gitStatus,
  handleGitRoute,
  parseNumstat,
  parsePorcelainV2,
  parsePrUrl,
  parsePrView,
  validateRelPath,
  type GitActionResult,
  type GitStatus,
} from "./gitapi.ts";
import type { SessionMeta } from "./protocol.ts";

/** A gh that does not exist: no test ever reaches GitHub. */
const NO_GH = { gh: path.join(os.tmpdir(), "maestro-no-such-gh-binary") };

let tmp: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  // Keep the user's global/system git config (signing, hooks, templates) out of the throwaway repos.
  for (const k of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) savedEnv[k] = process.env[k];
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "maestro-gitapi-")));
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

let seq = 0;
function dir(name: string): string {
  const d = path.join(tmp, `${name}-${++seq}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Empty repository on branch `main` with a local identity. */
function initRepo(name = "repo"): string {
  const d = dir(name);
  g(d, "init", "-q", "-b", "main");
  g(d, "config", "user.name", "Test User");
  g(d, "config", "user.email", "test@example.invalid");
  g(d, "config", "commit.gpgsign", "false");
  return d;
}

function write(repo: string, rel: string, content: string | Uint8Array): void {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

/** Repository with one commit: a.txt (3 lines), b.txt (2 lines), old name.txt (4 lines). */
function seededRepo(name = "repo"): string {
  const d = initRepo(name);
  write(d, "a.txt", "one\ntwo\nthree\n");
  write(d, "b.txt", "x\ny\n");
  write(d, "old name.txt", "r1\nr2\nr3\nr4\n");
  g(d, "add", "-A");
  g(d, "commit", "-q", "-m", "initial");
  return d;
}

function bareOrigin(repo: string): string {
  const bare = dir("origin") + ".git";
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  g(repo, "remote", "add", "origin", bare);
  return bare;
}

const file = (s: GitStatus, p: string) => s.files.find((f) => f.path === p);

function meta(cwd: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return { id: "s1", agent: "bash", command: "bash", args: [], cwd, status: "running", createdAt: 0, transport: "pty", ...extra } as SessionMeta;
}

// ---------------------------------------------------------------- parsing

describe("parsing", () => {
  test("porcelain v2: headers, ordinary, rename, unmerged, untracked", () => {
    const out = [
      "# branch.oid 1234",
      "# branch.head feature/x",
      "# branch.upstream origin/feature/x",
      "# branch.ab +2 -1",
      "1 .M N... 100644 100644 100644 aaa bbb with space.txt",
      "1 A. N... 000000 100644 100644 000 bbb new.txt",
      "1 D. N... 100644 000000 000000 aaa 000 gone.txt",
      "2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt",
      "old name.txt",
      "u UU N... 100644 100644 100644 100644 a b c conflict.txt",
      "? un tracked\nfile.txt",
      "! ignored.txt",
      "",
    ].join("\0");
    const p = parsePorcelainV2(out);
    expect(p.branch).toBe("feature/x");
    expect(p.upstream).toBe("origin/feature/x");
    expect(p.detached).toBe(false);
    expect(p.initial).toBe(false);
    expect([p.ahead, p.behind]).toEqual([2, 1]);
    expect(p.files).toEqual([
      { path: "with space.txt", status: "modified" },
      { path: "new.txt", status: "added" },
      { path: "gone.txt", status: "deleted" },
      { path: "new name.txt", origPath: "old name.txt", status: "renamed" },
      { path: "conflict.txt", status: "modified" },
      { path: "un tracked\nfile.txt", status: "untracked" },
    ]);
  });

  test("porcelain v2: detached and initial", () => {
    const detached = parsePorcelainV2("# branch.oid abc\0# branch.head (detached)\0");
    expect(detached.detached).toBe(true);
    expect(detached.branch).toBeUndefined();
    expect(parsePorcelainV2("# branch.oid (initial)\0# branch.head main\0")).toMatchObject({ initial: true, branch: "main" });
  });

  test("numstat -z: plain, binary, rename, tab in name", () => {
    const out = "3\t1\ta.txt\0-\t-\timg.png\0" + "2\t0\t\0old.txt\0new.txt\0" + "1\t1\ttab\tname.txt\0";
    expect(parseNumstat(out)).toEqual([
      { path: "a.txt", added: 3, removed: 1 },
      { path: "img.png", added: 0, removed: 0 },
      { path: "new.txt", origPath: "old.txt", added: 2, removed: 0 },
      { path: "tab\tname.txt", added: 1, removed: 1 },
    ]);
  });

  test("gh pr view output", () => {
    expect(parsePrView('{"number":7,"state":"OPEN","url":"https://github.com/o/r/pull/7"}')).toEqual({
      url: "https://github.com/o/r/pull/7",
      number: 7,
      state: "OPEN",
    });
    expect(parsePrView("no pull requests found")).toBeNull();
    expect(parsePrView('{"url":""}')).toBeNull();
  });

  test("gh pr create output", () => {
    expect(parsePrUrl("Creating pull request for x into main in o/r\n\nhttps://github.com/o/r/pull/12\n")).toBe("https://github.com/o/r/pull/12");
    expect(parsePrUrl('a pull request for branch "x" into branch "main" already exists:\nhttps://github.com/o/r/pull/3')).toBe(
      "https://github.com/o/r/pull/3"
    );
    expect(parsePrUrl("nothing here")).toBeNull();
  });

  test("countLines", () => {
    expect(countLines(Buffer.from(""))).toBe(0);
    expect(countLines(Buffer.from("a\nb\n"))).toBe(2);
    expect(countLines(Buffer.from("a\nb"))).toBe(2);
    expect(countLines(Buffer.from([97, 0, 10]))).toBe(0);
  });

  test("explainFailure picks git's own reason", () => {
    const stderr = [
      "To /tmp/origin.git",
      " ! [rejected]        main -> main (non-fast-forward)",
      "error: failed to push some refs to '/tmp/origin.git'",
      "hint: Updates were rejected because the tip of your current branch is behind",
    ].join("\n");
    expect(explainFailure("Push failed", { stdout: "", stderr })).toBe("Push failed: rejected: non-fast-forward");
    expect(explainFailure("Commit failed", { stdout: "", stderr: "fatal: unable to auto-detect email address\n" })).toBe(
      "Commit failed: unable to auto-detect email address"
    );
    expect(explainFailure("Push failed", { stdout: "", stderr: "" })).toBe("Push failed.");
    expect(explainFailure("Push failed", { stdout: "", stderr: "", timedOut: true })).toBe("Push failed: timed out.");
  });

  test("validateRelPath", () => {
    expect(validateRelPath("/r", "a/../b.txt")).toBe("b.txt");
    for (const bad of ["", "../x", "a/../../x", "/etc/passwd", "a\0b", ".", ".git/config"]) {
      expect(() => validateRelPath("/r", bad)).toThrow();
    }
  });
});

// ---------------------------------------------------------------- status

describe("gitStatus", () => {
  test("clean repo", async () => {
    const repo = seededRepo();
    const s = await gitStatus(repo);
    expect(s).toEqual({ isRepo: true, branch: "main", hasUpstream: false, ahead: 0, behind: 0, files: [], added: 0, removed: 0, pr: null });
  });

  test("base is passed through", async () => {
    const repo = seededRepo();
    expect((await gitStatus(repo, "main")).base).toBe("main");
  });

  test("modified, added, deleted, renamed, untracked with counts", async () => {
    const repo = seededRepo();
    write(repo, "a.txt", "one\nTWO\nthree\nfour\n"); // +2 -1
    write(repo, "added.txt", "n1\nn2\n");
    g(repo, "add", "added.txt"); // +2
    fs.rmSync(path.join(repo, "b.txt")); // -2
    g(repo, "mv", "old name.txt", "new name.txt"); // rename, no content change
    write(repo, "untracked file.txt", "u1\nu2\nu3"); // 3 lines, no trailing newline
    write(repo, "sub/dir/ünï.txt", "x\n");
    write(repo, "bin.dat", new Uint8Array([1, 0, 2, 10]));

    const s = await gitStatus(repo);
    expect(s.isRepo).toBe(true);
    expect(file(s, "a.txt")).toEqual({ path: "a.txt", status: "modified", added: 2, removed: 1 });
    expect(file(s, "added.txt")).toEqual({ path: "added.txt", status: "added", added: 2, removed: 0 });
    expect(file(s, "b.txt")).toEqual({ path: "b.txt", status: "deleted", added: 0, removed: 2 });
    expect(file(s, "new name.txt")).toEqual({ path: "new name.txt", status: "renamed", added: 0, removed: 0 });
    expect(file(s, "old name.txt")).toBeUndefined();
    expect(file(s, "untracked file.txt")).toEqual({ path: "untracked file.txt", status: "untracked", added: 3, removed: 0 });
    expect(file(s, "sub/dir/ünï.txt")).toEqual({ path: "sub/dir/ünï.txt", status: "untracked", added: 1, removed: 0 });
    expect(file(s, "bin.dat")).toEqual({ path: "bin.dat", status: "untracked", added: 0, removed: 0 });
    expect(s.files.length).toBe(7);
    expect(s.added).toBe(8);
    expect(s.removed).toBe(3);
  });

  test("renamed and edited file keeps its counts", async () => {
    const repo = seededRepo();
    g(repo, "mv", "old name.txt", "moved.txt");
    write(repo, "moved.txt", "r1\nr2\nr3\nr4\nr5\n");
    const s = await gitStatus(repo);
    expect(s.files).toEqual([{ path: "moved.txt", status: "renamed", added: 1, removed: 0 }]);
  });

  test("file name with a newline", async () => {
    const repo = seededRepo();
    write(repo, "odd\nname.txt", "a\n");
    const s = await gitStatus(repo);
    expect(s.files).toEqual([{ path: "odd\nname.txt", status: "untracked", added: 1, removed: 0 }]);
  });

  test("large untracked file counts 0", async () => {
    const repo = seededRepo();
    write(repo, "big.txt", "line\n".repeat(250_000));
    expect(file(await gitStatus(repo), "big.txt")?.added).toBe(0);
  });

  test("not a repository", async () => {
    const d = dir("plain");
    expect(await gitStatus(d)).toEqual({ isRepo: false, files: [], added: 0, removed: 0 });
    expect(await gitStatus(path.join(d, "missing"))).toEqual({ isRepo: false, files: [], added: 0, removed: 0 });
  });

  test("repository with no commits", async () => {
    const repo = initRepo();
    write(repo, "staged.txt", "a\nb\n");
    g(repo, "add", "staged.txt");
    write(repo, "loose.txt", "c\n");
    const s = await gitStatus(repo);
    expect(s.isRepo).toBe(true);
    expect(s.branch).toBe("main");
    expect(s.hasUpstream).toBe(false);
    expect(file(s, "staged.txt")).toEqual({ path: "staged.txt", status: "added", added: 2, removed: 0 });
    expect(file(s, "loose.txt")).toEqual({ path: "loose.txt", status: "untracked", added: 1, removed: 0 });
    expect(s.added).toBe(3);
    expect(s.pr).toBeNull();
  });

  test("detached HEAD has no branch", async () => {
    const repo = seededRepo();
    g(repo, "checkout", "-q", "--detach");
    const s = await gitStatus(repo);
    expect(s.isRepo).toBe(true);
    expect(s.branch).toBeUndefined();
    expect(s.hasUpstream).toBe(false);
  });

  test("a subfolder reports the whole repository, paths from its root", async () => {
    const repo = seededRepo();
    write(repo, "sub/x.txt", "1\n");
    const s = await gitStatus(path.join(repo, "sub"));
    expect(s.files).toEqual([{ path: "sub/x.txt", status: "untracked", added: 1, removed: 0 }]);
  });
});

// ---------------------------------------------------------------- diff

describe("gitDiff", () => {
  test("tracked file", async () => {
    const repo = seededRepo();
    write(repo, "a.txt", "one\nTWO\nthree\n");
    const d = await gitDiff(repo, "a.txt");
    expect(d.truncated).toBe(false);
    expect(d.diff).toContain("--- a/a.txt");
    expect(d.diff).toContain("-two");
    expect(d.diff).toContain("+TWO");
  });

  test("unchanged file gives an empty diff", async () => {
    const repo = seededRepo();
    expect(await gitDiff(repo, "a.txt")).toEqual({ diff: "", truncated: false });
  });

  test("untracked file, name with a space", async () => {
    const repo = seededRepo();
    write(repo, "new file.txt", "hello\nworld\n");
    const d = await gitDiff(repo, "new file.txt");
    expect(d.diff).toContain("new file mode");
    expect(d.diff).toContain("+hello");
    expect(d.diff).toContain("+world");
    expect(d.truncated).toBe(false);
  });

  test("deleted and staged files", async () => {
    const repo = seededRepo();
    fs.rmSync(path.join(repo, "b.txt"));
    write(repo, "s.txt", "staged\n");
    g(repo, "add", "s.txt");
    expect((await gitDiff(repo, "b.txt")).diff).toContain("deleted file mode");
    expect((await gitDiff(repo, "s.txt")).diff).toContain("+staged");
  });

  test("repository with no commits", async () => {
    const repo = initRepo();
    write(repo, "s.txt", "staged\n");
    g(repo, "add", "s.txt");
    write(repo, "u.txt", "loose\n");
    expect((await gitDiff(repo, "s.txt")).diff).toContain("+staged");
    expect((await gitDiff(repo, "u.txt")).diff).toContain("+loose");
  });

  test("pathspec characters are taken literally", async () => {
    const repo = seededRepo();
    write(repo, "a.txt", "changed\n");
    write(repo, "*.txt", "star\n");
    const d = await gitDiff(repo, "*.txt");
    expect(d.diff).toContain("+star");
    expect(d.diff).not.toContain("changed");
  });

  test("large diff is capped", async () => {
    const repo = seededRepo();
    write(repo, "huge.txt", "0123456789\n".repeat(60_000));
    const d = await gitDiff(repo, "huge.txt");
    expect(d.truncated).toBe(true);
    expect(d.diff.length).toBe(400_000);
  });

  test("path traversal and bad paths are rejected", async () => {
    const repo = seededRepo();
    fs.writeFileSync(path.join(path.dirname(repo), "secret.txt"), "secret\n");
    for (const bad of ["../secret.txt", "sub/../../secret.txt", path.join(path.dirname(repo), "secret.txt"), "/etc/hosts", "a\0b", "", ".git/config"]) {
      await expect(gitDiff(repo, bad)).rejects.toThrow();
    }
    await expect(gitDiff(repo, "../secret.txt")).rejects.toThrow("The path must stay inside the working folder.");
  });

  test("a symlinked folder that leaves the repository is rejected", async () => {
    const repo = seededRepo();
    const outside = dir("outside");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret\n");
    fs.symlinkSync(outside, path.join(repo, "link"));
    await expect(gitDiff(repo, "link/secret.txt")).rejects.toThrow("The path must stay inside the working folder.");
  });

  test("not a repository", async () => {
    await expect(gitDiff(dir("plain"), "a.txt")).rejects.toThrow("Not a git repository.");
  });
});

// ---------------------------------------------------------------- actions

describe("gitAction", () => {
  test("commit with a message", async () => {
    const repo = seededRepo();
    write(repo, "a.txt", "changed\n");
    write(repo, "new.txt", "new\n");
    const r = await gitAction(repo, "commit", { message: "feat: change things\n\nBody line." });
    expect(r.ok).toBe(true);
    expect(r.steps.length).toBe(1);
    expect(r.steps[0]?.step).toBe("commit");
    expect(r.steps[0]?.message).toMatch(/^Committed [0-9a-f]{7,}$/);
    expect(g(repo, "log", "-1", "--format=%B").trim()).toBe("feat: change things\n\nBody line.");
    expect((await gitStatus(repo)).files).toEqual([]);
  });

  test("commit without a message fails and stages nothing", async () => {
    const repo = seededRepo();
    write(repo, "new.txt", "new\n");
    for (const message of [undefined, "", "   \n"]) {
      const r = await gitAction(repo, "commit_push", { message });
      expect(r).toEqual({ ok: false, steps: [{ step: "commit", ok: false, message: "Enter a commit message." }] });
    }
    expect(g(repo, "status", "--porcelain")).toBe("?? new.txt\n");
  });

  test("nothing to commit succeeds, even without a message", async () => {
    const repo = seededRepo();
    const r = await gitAction(repo, "commit", {});
    expect(r).toEqual({ ok: true, steps: [{ step: "commit", ok: true, message: "Nothing to commit" }] });
  });

  test("first commit in an empty repository", async () => {
    const repo = initRepo();
    write(repo, "a.txt", "a\n");
    const r = await gitAction(repo, "commit", { message: "first" });
    expect(r.ok).toBe(true);
    expect(g(repo, "log", "--format=%s").trim()).toBe("first");
  });

  test("push: first push sets the upstream, second push works", async () => {
    const repo = seededRepo();
    const bare = bareOrigin(repo);

    const first = await gitAction(repo, "push", {});
    expect(first).toEqual({ ok: true, steps: [{ step: "push", ok: true, message: "Pushed main" }] });
    expect(g(repo, "rev-parse", "--abbrev-ref", "@{upstream}").trim()).toBe("origin/main");
    expect(g(bare, "rev-parse", "main").trim()).toBe(g(repo, "rev-parse", "HEAD").trim());

    write(repo, "a.txt", "second\n");
    const second = await gitAction(repo, "commit_push", { message: "second" });
    expect(second.ok).toBe(true);
    expect(second.steps.map((s) => [s.step, s.ok])).toEqual([
      ["commit", true],
      ["push", true],
    ]);
    expect(g(bare, "rev-parse", "main").trim()).toBe(g(repo, "rev-parse", "HEAD").trim());

    const s = await gitStatus(repo, undefined, NO_GH);
    expect(s.hasUpstream).toBe(true);
    expect([s.ahead, s.behind]).toEqual([0, 0]);
    expect(s.pr).toBeNull();

    const third = await gitAction(repo, "push", {});
    expect(third).toEqual({ ok: true, steps: [{ step: "push", ok: true, message: "main is already up to date" }] });
  });

  test("status reports ahead after a local commit", async () => {
    const repo = seededRepo();
    bareOrigin(repo);
    await gitAction(repo, "push", {});
    write(repo, "a.txt", "ahead\n");
    await gitAction(repo, "commit", { message: "ahead" });
    const s = await gitStatus(repo, undefined, NO_GH);
    expect([s.hasUpstream, s.ahead, s.behind]).toEqual([true, 1, 0]);
  });

  test("push rejected by the remote reports git's reason", async () => {
    const repo = seededRepo();
    const bare = bareOrigin(repo);
    await gitAction(repo, "push", {});

    const other = dir("other");
    execFileSync("git", ["clone", "-q", bare, other]);
    g(other, "config", "user.name", "Other");
    g(other, "config", "user.email", "other@example.invalid");
    write(other, "theirs.txt", "theirs\n");
    g(other, "add", "-A");
    g(other, "commit", "-q", "-m", "theirs");
    g(other, "push", "-q");

    write(repo, "mine.txt", "mine\n");
    const r = await gitAction(repo, "commit_push_pr", { message: "mine" }, NO_GH);
    expect(r.ok).toBe(false);
    expect(r.steps.map((s) => [s.step, s.ok])).toEqual([
      ["commit", true],
      ["push", false],
    ]);
    expect(r.steps[1]?.message).toBe("Push failed: rejected: fetch first");
  });

  test("push with no remote fails cleanly", async () => {
    const repo = seededRepo();
    const r = await gitAction(repo, "push", {});
    expect(r).toEqual({ ok: false, steps: [{ step: "push", ok: false, message: 'Cannot push: this repository has no remote named "origin".' }] });
  });

  test("push on a detached HEAD is refused", async () => {
    const repo = seededRepo();
    bareOrigin(repo);
    g(repo, "checkout", "-q", "--detach");
    const r = await gitAction(repo, "push", {});
    expect(r.ok).toBe(false);
    expect(r.steps[0]?.message).toContain("HEAD is detached");
  });

  test("not a repository", async () => {
    const r = await gitAction(dir("plain"), "commit_push", { message: "x" });
    expect(r).toEqual({ ok: false, steps: [{ step: "commit", ok: false, message: "Not a git repository." }] });
  });

  test("pr step without gh", async () => {
    const repo = seededRepo();
    bareOrigin(repo);
    const only = await gitAction(repo, "create_pr", {}, NO_GH);
    expect(only).toEqual({ ok: false, steps: [{ step: "pr", ok: false, message: "Install the GitHub CLI (gh) to open pull requests." }] });

    write(repo, "a.txt", "for pr\n");
    const all: GitActionResult = await gitAction(repo, "commit_push_pr", { message: "for pr", base: "main" }, NO_GH);
    expect(all.ok).toBe(false);
    expect(all.steps.map((s) => [s.step, s.ok])).toEqual([
      ["commit", true],
      ["push", true],
      ["pr", false],
    ]);
    expect(all.steps[2]?.message).toBe("Install the GitHub CLI (gh) to open pull requests.");
    expect(all.prUrl).toBeUndefined();
  });
});

// ---------------------------------------------------------------- route glue

describe("handleGitRoute", () => {
  const q = (o: Record<string, string> = {}) => new URLSearchParams(o);

  test("other paths are not handled", async () => {
    expect(await handleGitRoute("GET", "/api/list", q(), undefined, undefined)).toBeNull();
    expect(await handleGitRoute("GET", "/api/git/other", q(), undefined, undefined)).toBeNull();
    expect(await handleGitRoute("GET", "/api/git/status/", q(), undefined, undefined)).toBeNull();
  });

  test("unknown thread is 404", async () => {
    const routes: [string, string][] = [
      ["GET", "/api/git/status"],
      ["GET", "/api/git/diff"],
      ["POST", "/api/git/action"],
    ];
    for (const [m, p] of routes) {
      expect(await handleGitRoute(m, p, q(), {}, undefined)).toEqual({ status: 404, data: { error: "Thread not found." } });
    }
  });

  test("wrong method is 405", async () => {
    const m = meta(dir("plain"));
    expect((await handleGitRoute("POST", "/api/git/status", q(), {}, m))?.status).toBe(405);
    expect((await handleGitRoute("POST", "/api/git/diff", q(), {}, m))?.status).toBe(405);
    expect((await handleGitRoute("GET", "/api/git/action", q(), {}, m))?.status).toBe(405);
  });

  test("status: 200, uses the worktree and base when present", async () => {
    const repo = seededRepo();
    write(repo, "n.txt", "n\n");
    const plain = dir("plain");

    const a = await handleGitRoute("GET", "/api/git/status", q({ id: "s1" }), undefined, meta(repo));
    expect(a?.status).toBe(200);
    expect((a?.data as GitStatus).files).toEqual([{ path: "n.txt", status: "untracked", added: 1, removed: 0 }]);
    expect((a?.data as GitStatus).base).toBeUndefined();

    const b = await handleGitRoute("GET", "/api/git/status", q(), undefined, meta(plain, { git: { repo, branch: "main", worktree: repo, base: "main" } }));
    expect((b?.data as GitStatus).isRepo).toBe(true);
    expect((b?.data as GitStatus).base).toBe("main");

    const c = await handleGitRoute("GET", "/api/git/status", q(), undefined, meta(plain));
    expect(c).toEqual({ status: 200, data: { isRepo: false, files: [], added: 0, removed: 0 } });
  });

  test("diff: 200, 400 for a missing or bad path", async () => {
    const repo = seededRepo();
    write(repo, "a.txt", "changed\n");
    const m = meta(repo);
    const ok = await handleGitRoute("GET", "/api/git/diff", q({ path: "a.txt" }), undefined, m);
    expect(ok?.status).toBe(200);
    expect((ok?.data as { diff: string }).diff).toContain("+changed");

    expect(await handleGitRoute("GET", "/api/git/diff", q(), undefined, m)).toEqual({ status: 400, data: { error: "A file path is required." } });
    expect(await handleGitRoute("GET", "/api/git/diff", q({ path: "../x" }), undefined, m)).toEqual({
      status: 400,
      data: { error: "The path must stay inside the working folder." },
    });
    expect((await handleGitRoute("GET", "/api/git/diff", q({ path: "/etc/hosts" }), undefined, m))?.status).toBe(400);
    expect((await handleGitRoute("GET", "/api/git/diff", q({ path: "a.txt" }), undefined, meta(dir("plain"))))?.status).toBe(400);
  });

  test("action: 400 for bad input, 200 with step results", async () => {
    const repo = seededRepo();
    const m = meta(repo);
    for (const body of [undefined, null, "commit", {}, { action: "rebase" }, { action: 3 }, { action: "toString" }]) {
      expect(await handleGitRoute("POST", "/api/git/action", q(), body, m)).toEqual({ status: 400, data: { error: "Unknown git action." } });
    }
    expect((await handleGitRoute("POST", "/api/git/action", q(), { action: "commit", message: 5 }, m))?.status).toBe(400);

    write(repo, "a.txt", "changed\n");
    const noMsg = await handleGitRoute("POST", "/api/git/action", q(), { id: "s1", action: "commit" }, m);
    expect(noMsg).toEqual({ status: 200, data: { ok: false, steps: [{ step: "commit", ok: false, message: "Enter a commit message." }] } });

    const done = await handleGitRoute("post", "/api/git/action", q(), { id: "s1", action: "commit", message: "via route" }, m);
    expect(done?.status).toBe(200);
    expect((done?.data as GitActionResult).ok).toBe(true);
    expect(g(repo, "log", "-1", "--format=%s").trim()).toBe("via route");
  });
});

describe("review fixes", () => {
  test("explainFailure never shows credentials embedded in a remote URL", () => {
    const msg = explainFailure("Push failed", {
      stdout: "",
      stderr: "fatal: unable to access 'https://someone:s3cr3t-token@github.com/acme/repo.git/': The requested URL returned error: 403",
    });
    expect(msg).not.toContain("s3cr3t-token");
    expect(msg).not.toContain("someone");
    expect(msg).toContain("https://github.com/acme/repo.git/");
  });
});
