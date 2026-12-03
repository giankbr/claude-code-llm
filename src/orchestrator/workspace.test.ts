import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listBranches, parseBranches, parseWorktrees, switchBranch, type Branches } from "./branches.ts";
import { cleanLabel, isSessionId, listCheckpoints, parseCheckpointRefs, parseRawDiff, restoreCheckpoint, takeCheckpointWith } from "./checkpoints.ts";
import { listTree, looksLikeText, orderEntries, readFileContent, saveFile, SAVE_TEXT_MAX, sniffImage, TEXT_CAP, TREE_LIMIT, type FileContent, type SaveResult } from "./fsapi.ts";
import { filterCommits, gitLog, mergePr, parseLimit, parseLog, parsePrDetails, parseRefs, prDetails, type Commit } from "./gitlog.ts";
import { listOpenApps, openInApp, type OpenApp, type OpenDeps } from "./openapp.ts";
import type { SessionMeta } from "./protocol.ts";
import { readScripts } from "./scripts.ts";
import { dropCheckpoints, handleWorkspaceRoute, handleWorkspaceRouteWith, takeCheckpoint, type Checkpoint, type RestoreResult } from "./workspace.ts";

let tmp: string;
const savedEnv: Record<string, string | undefined> = {};
const ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test Author",
  GIT_AUTHOR_EMAIL: "author@example.invalid",
  GIT_COMMITTER_NAME: "Test Author",
  GIT_COMMITTER_EMAIL: "author@example.invalid",
};

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "podyum-workspace-")));
  // Keep the user's git config out of the throwaway repos, and the module's temp files inside `tmp`.
  for (const k of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "TMPDIR"]) savedEnv[k] = process.env[k];
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  fs.mkdirSync(path.join(tmp, "systmp"));
  process.env.TMPDIR = path.join(tmp, "systmp");
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...ENV }, stdio: ["ignore", "pipe", "pipe"] });
}

let counter = 0;
function folder(name: string): string {
  const dir = path.join(tmp, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function repo(name: string): string {
  const dir = folder(name);
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

function write(root: string, rel: string, content: string | Uint8Array = rel + "\n"): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (root: string, rel: string) => fs.existsSync(path.join(root, rel));

function meta(cwd: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return { id: "s1", agent: "claude", command: "claude", args: [], cwd, status: "running", createdAt: 1, transport: "acp", ...extra };
}

const NO_GH = () => ({ gh: path.join(tmp, "no-such-gh-binary") });

/** A `gh` that prints `stdout`/`stderr`, exits with `code`, and appends its arguments to `<script>.log`. */
function fakeGh(name: string, opts: { stdout?: string; stderr?: string; code?: number }): string {
  const dir = folder("gh");
  const script = path.join(dir, name);
  fs.writeFileSync(path.join(dir, "out"), opts.stdout ?? "");
  fs.writeFileSync(path.join(dir, "err"), opts.stderr ?? "");
  fs.writeFileSync(
    script,
    `#!/bin/sh\necho "$@" >> "${script}.log"\ncat "${dir}/out"\ncat "${dir}/err" >&2\nexit ${opts.code ?? 0}\n`,
    { mode: 0o755 }
  );
  return script;
}

async function expectStatus(p: Promise<unknown>, name: string, pattern: RegExp): Promise<void> {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect((err as Error | undefined)?.name).toBe(name);
  expect((err as Error).message).toMatch(pattern);
}

// ---------------------------------------------------------------- tree

describe("fs tree", () => {
  test("folders first, names ignoring case, .git hidden, ignored marked", async () => {
    const root = repo("tree");
    write(root, ".gitignore", "node_modules/\n*.log\nbuild/\n");
    for (const f of ["b.txt", "A.txt", "c.TXT", "debug.log", "Zeta/z.txt", "alpha/a.txt", "node_modules/pkg/index.js", "build/out.js", "src/x.ts"]) write(root, f);
    git(root, "add", "-A");
    const { entries, truncated } = await listTree(root, undefined);
    expect(truncated).toBe(false);
    expect(entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
      "dir:alpha",
      "dir:build",
      "dir:node_modules",
      "dir:src",
      "dir:Zeta",
      "file:.gitignore",
      "file:A.txt",
      "file:b.txt",
      "file:c.TXT",
      "file:debug.log",
    ]);
    expect(entries.filter((e) => e.ignored).map((e) => e.name)).toEqual(["build", "node_modules", "debug.log"]);
    expect(entries.find((e) => e.name === "src")).toEqual({ name: "src", path: "src", kind: "dir" });
  });

  test("a subfolder, with paths relative to the working folder", async () => {
    const root = repo("tree-sub");
    write(root, ".gitignore", "*.tmp\n");
    write(root, "src/deep/a.ts");
    write(root, "src/b.ts");
    write(root, "src/c.tmp");
    const { entries } = await listTree(root, "src");
    expect(entries).toEqual([
      { name: "deep", path: "src/deep", kind: "dir" },
      { name: "b.ts", path: "src/b.ts", kind: "file" },
      { name: "c.tmp", path: "src/c.tmp", kind: "file", ignored: true },
    ]);
    expect((await listTree(root, "./src/deep/..")).entries.map((e) => e.path)).toEqual(["src/deep", "src/b.ts", "src/c.tmp"]);
    // Everything inside an ignored folder is ignored.
    write(root, ".gitignore", "out/\n");
    write(root, "out/x.js");
    expect((await listTree(root, "out")).entries).toEqual([{ name: "x.js", path: "out/x.js", kind: "file", ignored: true }]);
  });

  test("outside a git repository nothing is marked ignored", async () => {
    const root = folder("tree-plain");
    write(root, ".gitignore", "*.log\n");
    write(root, "a.log");
    write(root, "node_modules/x.js");
    const { entries } = await listTree(root, "");
    expect(entries.map((e) => e.name)).toEqual(["node_modules", ".gitignore", "a.log"]);
    expect(entries.some((e) => "ignored" in e)).toBe(false);
  });

  test("cut at 2,000 entries", async () => {
    const root = folder("tree-big");
    fs.mkdirSync(path.join(root, "many"));
    for (let i = 0; i < TREE_LIMIT + 5; i++) fs.writeFileSync(path.join(root, "many", `f${String(i).padStart(5, "0")}`), "");
    fs.mkdirSync(path.join(root, "many", "zz-dir"));
    const { entries, truncated } = await listTree(root, "many");
    expect(truncated).toBe(true);
    expect(entries.length).toBe(TREE_LIMIT);
    expect(entries[0]).toEqual({ name: "zz-dir", path: "many/zz-dir", kind: "dir" });
    expect(entries[1]?.name).toBe("f00000");
    expect((await listTree(root, undefined)).truncated).toBe(false);
  });

  test("links: a linked folder inside is a folder, one pointing outside cannot be opened", async () => {
    const root = repo("tree-links");
    const outside = folder("outside");
    write(outside, "secret.txt", "secret");
    write(root, "real/a.txt");
    fs.symlinkSync(path.join(root, "real"), path.join(root, "inner"));
    fs.symlinkSync(outside, path.join(root, "outer"));
    fs.symlinkSync(path.join(root, "nowhere"), path.join(root, "broken"));
    const { entries } = await listTree(root, undefined);
    expect(entries.map((e) => `${e.kind}:${e.name}`)).toEqual(["dir:inner", "dir:outer", "dir:real", "file:broken"]);
    expect((await listTree(root, "inner")).entries).toEqual([{ name: "a.txt", path: "inner/a.txt", kind: "file" }]);
    await expectStatus(listTree(root, "outer"), "GitInputError", /inside the working folder/);
    await expectStatus(readFileContent(root, "outer/secret.txt"), "GitInputError", /inside the working folder/);
  });

  test("bad paths", async () => {
    const root = repo("tree-bad");
    write(root, "a.txt");
    await expectStatus(listTree(root, ".."), "GitInputError", /inside the working folder/);
    await expectStatus(listTree(root, "../" + path.basename(root) + "-sibling"), "GitInputError", /inside the working folder/);
    // Leaving and coming back is the folder itself.
    expect((await listTree(root, "../" + path.basename(root))).entries.map((e) => e.path)).toEqual(["a.txt"]);
    await expectStatus(listTree(root, "/etc"), "GitInputError", /relative/);
    await expectStatus(listTree(root, ".git"), "GitInputError", /not valid/);
    await expectStatus(listTree(root, "a.txt"), "GitInputError", /file, not a folder/);
    await expectStatus(listTree(root, "nope"), "WorkspaceNotFound", /Folder not found/);
    await expectStatus(listTree(path.join(root, "gone"), undefined), "GitInputError", /no longer exists/);
  });

  test("orderEntries", () => {
    const names = (list: { name: string; kind: "dir" | "file" }[]) => orderEntries(list).map((e) => e.name);
    expect(names([{ name: "b", kind: "file" }, { name: "B", kind: "file" }, { name: "a", kind: "file" }, { name: "z", kind: "dir" }])).toEqual(["z", "a", "B", "b"]);
  });
});

// ---------------------------------------------------------------- file

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3, 255]);

describe("fs file", () => {
  test("text", async () => {
    const root = folder("file-text");
    write(root, "src/héllo.ts", "const a = 'ü→😀';\n");
    write(root, "empty.txt", "");
    expect(await readFileContent(root, "src/héllo.ts")).toEqual({
      kind: "text",
      path: "src/héllo.ts",
      text: "const a = 'ü→😀';\n",
      size: Buffer.byteLength("const a = 'ü→😀';\n"),
      truncated: false,
      mtime: expect.any(Number),
    });
    expect(await readFileContent(root, "./src/../empty.txt")).toEqual({ kind: "text", path: "empty.txt", text: "", size: 0, truncated: false, mtime: expect.any(Number) });
  });

  test("long text is cut at 400,000 chars without breaking a character", async () => {
    const root = folder("file-long");
    write(root, "long.txt", "a".repeat(TEXT_CAP + 1000));
    const long = (await readFileContent(root, "long.txt")) as Extract<FileContent, { kind: "text" }>;
    expect(long.kind).toBe("text");
    expect(long.text.length).toBe(TEXT_CAP);
    expect(long.truncated).toBe(true);
    expect(long.size).toBe(TEXT_CAP + 1000);

    write(root, "exact.txt", "b".repeat(TEXT_CAP));
    const exact = (await readFileContent(root, "exact.txt")) as Extract<FileContent, { kind: "text" }>;
    expect(exact.truncated).toBe(false);
    expect(exact.text.length).toBe(TEXT_CAP);

    // 4-byte characters (2 chars each): the cut falls between whole characters, also where the read ends.
    write(root, "emoji.txt", "x" + "😀".repeat(TEXT_CAP));
    const emoji = (await readFileContent(root, "emoji.txt")) as Extract<FileContent, { kind: "text" }>;
    expect(emoji.truncated).toBe(true);
    expect(emoji.text.length).toBe(TEXT_CAP - 1);
    expect(emoji.text.endsWith("😀")).toBe(true);
    expect(emoji.text.includes("�")).toBe(false);

    write(root, "wide.txt", "€".repeat(TEXT_CAP + 10));
    const wide = (await readFileContent(root, "wide.txt")) as Extract<FileContent, { kind: "text" }>;
    expect(wide.text).toBe("€".repeat(TEXT_CAP));
    expect(wide.truncated).toBe(true);
  });

  test("images by content, binary for the rest", async () => {
    const root = folder("file-kinds");
    write(root, "pic.dat", PNG);
    write(root, "photo.jpg", Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2]));
    write(root, "anim.gif", Buffer.concat([Buffer.from("GIF89a"), Buffer.from([1, 0, 1, 0, 0])]));
    write(root, "w.webp", Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPVP8 ")]));
    write(root, "logo.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>");
    write(root, "fake.png", "just text");
    write(root, "blob.bin", Uint8Array.from([1, 2, 0, 3]));
    write(root, "latin1.txt", Uint8Array.from([0x63, 0x61, 0x66, 0xe9]));
    const big = Buffer.alloc(5 * 1024 * 1024 + 1);
    big.set(PNG);
    write(root, "big.png", big);

    expect(await readFileContent(root, "pic.dat")).toEqual({
      kind: "image",
      path: "pic.dat",
      mime: "image/png",
      dataUrl: "data:image/png;base64," + Buffer.from(PNG).toString("base64"),
      size: PNG.length,
    });
    expect(((await readFileContent(root, "photo.jpg")) as { mime: string }).mime).toBe("image/jpeg");
    expect(((await readFileContent(root, "anim.gif")) as { mime: string }).mime).toBe("image/gif");
    expect(((await readFileContent(root, "w.webp")) as { mime: string }).mime).toBe("image/webp");
    expect((await readFileContent(root, "logo.svg")).kind).toBe("text");
    expect((await readFileContent(root, "fake.png")).kind).toBe("text");
    expect(await readFileContent(root, "blob.bin")).toEqual({ kind: "binary", path: "blob.bin", size: 4 });
    expect(await readFileContent(root, "latin1.txt")).toEqual({ kind: "binary", path: "latin1.txt", size: 4 });
    expect(await readFileContent(root, "big.png")).toEqual({ kind: "binary", path: "big.png", size: big.length });
  });

  test("missing, traversal, links, .git, folders", async () => {
    const root = repo("file-bad");
    const outside = folder("outside");
    write(outside, "secret.txt", "secret");
    write(root, "a.txt", "inside");
    write(root, "dir/b.txt");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "leak.txt"));
    fs.symlinkSync(path.join(root, "a.txt"), path.join(root, "alias.txt"));
    fs.symlinkSync(path.join(root, ".git"), path.join(root, "dotgit"));
    fs.symlinkSync(path.join(outside, "not-there"), path.join(root, "dangling"));

    await expectStatus(readFileContent(root, "nope.txt"), "WorkspaceNotFound", /File not found/);
    await expectStatus(readFileContent(root, "a.txt/x"), "WorkspaceNotFound", /File not found/);
    await expectStatus(readFileContent(root, "../" + path.basename(outside) + "/secret.txt"), "GitInputError", /inside the working folder/);
    await expectStatus(readFileContent(root, "dir/../../x"), "GitInputError", /inside the working folder/);
    await expectStatus(readFileContent(root, path.join(outside, "secret.txt")), "GitInputError", /relative/);
    await expectStatus(readFileContent(root, "leak.txt"), "GitInputError", /inside the working folder/);
    await expectStatus(readFileContent(root, "dangling"), "WorkspaceNotFound", /File not found/);
    await expectStatus(readFileContent(root, ".git/config"), "GitInputError", /not valid/);
    await expectStatus(readFileContent(root, "dotgit/config"), "GitInputError", /not valid/);
    await expectStatus(readFileContent(root, "dir"), "GitInputError", /folder, not a file/);
    await expectStatus(readFileContent(root, ""), "GitInputError", /required/);
    await expectStatus(readFileContent(root, "a\0b"), "GitInputError", /not valid/);
    await expectStatus(readFileContent(root, 5), "GitInputError", /text/);
    expect(await readFileContent(root, "alias.txt")).toEqual({ kind: "text", path: "alias.txt", text: "inside", size: 6, truncated: false, mtime: expect.any(Number) });
  });

  test("sniffing helpers", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(Buffer.from("<svg/>"))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
    expect(looksLikeText(Buffer.from("héllo"), true)).toBe(true);
    // a character cut by the end of the first chunk is fine, at the end of the file it is not
    expect(looksLikeText(Buffer.from("é").subarray(0, 1), false)).toBe(true);
    expect(looksLikeText(Buffer.from("é").subarray(0, 1), true)).toBe(false);
    expect(looksLikeText(Uint8Array.from([65, 0]), true)).toBe(false);
  });
});

// ---------------------------------------------------------------- log

describe("git log", () => {
  let root: string;
  beforeAll(() => {
    root = repo("log");
    write(root, "a.txt", "1");
    git(root, "add", "-A");
    git(root, "-c", "user.name=Ada Lovelace", "-c", "user.email=a@example.invalid", "commit", "-q", "-m", "first: add a", "--author=Ada Lovelace <a@example.invalid>", "--date=2024-01-02T03:04:05Z");
    git(root, "tag", "v1");
    write(root, "a.txt", "2");
    git(root, "commit", "-qam", "Second change, with | pipes and \"quotes\"", "--author=Bob <b@example.invalid>");
    git(root, "branch", "other");
    write(root, "a.txt", "3");
    git(root, "commit", "-qam", "third", "--author=Ada Lovelace <a@example.invalid>");
    git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
    // a commit that is not on the current branch
    git(root, "checkout", "-q", "-b", "side", "v1");
    write(root, "side.txt");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "side work");
    git(root, "checkout", "-q", "main");
  });

  test("newest first, with refs, only the current branch", async () => {
    const { commits } = await gitLog(root);
    expect(commits.map((c) => c.subject)).toEqual(["third", 'Second change, with | pipes and "quotes"', "first: add a"]);
    expect(commits.map((c) => c.author)).toEqual(["Ada Lovelace", "Bob", "Ada Lovelace"]);
    expect(commits[0]?.refs).toEqual(["HEAD", "main", "origin/main"]);
    expect(commits[1]?.refs).toEqual(["other"]);
    expect(commits[2]?.refs).toEqual(["tag: v1"]);
    expect(commits[2]?.ts).toBe(Date.parse("2024-01-02T03:04:05Z"));
    for (const c of commits) {
      expect(c.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(c.sha.startsWith(c.short)).toBe(true);
    }
    expect(commits[0]?.sha).toBe(git(root, "rev-parse", "HEAD").trim());
  });

  test("limit", async () => {
    expect((await gitLog(root, { limit: "2" })).commits.length).toBe(2);
    expect((await gitLog(root, { limit: "100000" })).commits.length).toBe(3);
    expect(parseLimit(undefined)).toBe(60);
    expect(parseLimit("5000")).toBe(300);
    for (const bad of ["0", "-1", "abc", "1.5", "--all"]) expect(() => parseLimit(bad)).toThrow(/limit/);
  });

  test("q filters subject, author and sha; user text never reaches git", async () => {
    const all = (await gitLog(root)).commits;
    const subjects = async (q: string, limit?: string) => (await gitLog(root, { q, limit })).commits.map((c) => c.subject);
    expect(await subjects("SECOND")).toEqual(['Second change, with | pipes and "quotes"']);
    expect(await subjects("ada")).toEqual(["third", "first: add a"]);
    expect(await subjects("ada", "1")).toEqual(["third"]);
    expect(await subjects((all[2]?.sha ?? "").slice(0, 9).toUpperCase())).toEqual(["first: add a"]);
    expect(await subjects("  third ")).toEqual(["third"]);
    for (const q of ["--all", "-n1", "--output=" + path.join(root, "pwned"), "side", ".*", "$(touch pwned)"]) expect(await subjects(q)).toEqual([]);
    expect(exists(root, "pwned")).toBe(false);
    await expectStatus(gitLog(root, { q: "x".repeat(201) }), "GitInputError", /too long/);
  });

  test("no commits yet, and no repository", async () => {
    expect(await gitLog(repo("log-empty"))).toEqual({ commits: [] });
    expect(await gitLog(folder("log-plain"))).toEqual({ commits: [] });
  });

  test("checkpoints do not show up as refs", async () => {
    const r = repo("log-cp");
    write(r, "a.txt");
    git(r, "add", "-A");
    git(r, "commit", "-qm", "one");
    expect(await takeCheckpointWith({}, r, "s1", 1, "hello")).toBe(true);
    const { commits } = await gitLog(r);
    expect(commits.map((c) => c.subject)).toEqual(["one"]);
    expect(commits[0]?.refs).toEqual(["HEAD", "main"]);
  });

  test("parsing", () => {
    expect(parseRefs("")).toEqual([]);
    expect(parseRefs("HEAD -> main, origin/main, tag: v1")).toEqual(["HEAD", "main", "origin/main", "tag: v1"]);
    expect(parseRefs("HEAD, tag: v2.0, origin/HEAD")).toEqual(["HEAD", "tag: v2.0", "origin/HEAD"]);
    const sha = "a".repeat(40);
    const out = `${sha}\x1faaaaaaa\x1fsubject\x1fAuthor\x1f1700000000\x1fHEAD -> main\x1e\nnot a record\x1e\n${"b".repeat(40)}\x1fbbbbbbb\x1f\x1f\x1f17\x1f\x1e\n`;
    expect(parseLog(out)).toEqual([
      { sha, short: "aaaaaaa", subject: "subject", author: "Author", ts: 1_700_000_000_000, refs: ["HEAD", "main"] },
      { sha: "b".repeat(40), short: "bbbbbbb", subject: "", author: "", ts: 17_000, refs: [] },
    ]);
    const c = (subject: string, author: string, s: string): Commit => ({ sha: s.repeat(40), short: s.repeat(7), subject, author, ts: 0, refs: [] });
    expect(filterCommits([c("Fix bug", "Ann", "a"), c("docs", "Bugsy", "b"), c("x", "y", "c")], "BUG", 10).length).toBe(2);
    expect(filterCommits([c("x", "y", "c")], "ccc", 10).length).toBe(1);
    expect(filterCommits([c("x", "y", "ac")], "c", 10).length).toBe(0);
  });
});

// ---------------------------------------------------------------- pull request

const PR_JSON = JSON.stringify({
  number: 12,
  url: "https://github.com/acme/app/pull/12",
  title: "Add the thing",
  state: "OPEN",
  isDraft: true,
  baseRefName: "main",
  headRefName: "feature",
  mergeable: "MERGEABLE",
  statusCheckRollup: [
    { __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.example/1" },
    { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci.example/2" },
    { __typename: "CheckRun", name: "e2e", status: "IN_PROGRESS", conclusion: "" },
    { __typename: "CheckRun", name: "optional", status: "COMPLETED", conclusion: "SKIPPED", detailsUrl: "javascript:alert(1)" },
    { __typename: "StatusContext", context: "deploy/preview", state: "PENDING", targetUrl: "https://deploy.example/3" },
    { __typename: "StatusContext", context: "legacy", state: "ERROR" },
    { nonsense: true },
  ],
});

describe("pull request", () => {
  let withRemote: string;
  beforeAll(() => {
    withRemote = repo("pr");
    git(withRemote, "remote", "add", "origin", "https://github.invalid/acme/app.git");
  });

  test("details from gh", async () => {
    const gh = fakeGh("gh", { stdout: PR_JSON });
    expect(await prDetails(withRemote, { gh })).toEqual({
      pr: {
        number: 12,
        url: "https://github.com/acme/app/pull/12",
        title: "Add the thing",
        state: "OPEN",
        draft: true,
        base: "main",
        head: "feature",
        mergeable: "MERGEABLE",
        checks: [
          { name: "build", status: "pass", url: "https://ci.example/1" },
          { name: "lint", status: "fail", url: "https://ci.example/2" },
          { name: "e2e", status: "pending" },
          { name: "optional", status: "skipped" },
          { name: "deploy/preview", status: "pending", url: "https://deploy.example/3" },
          { name: "legacy", status: "fail" },
        ],
        feedback: [],
      },
    });
    const log = fs.readFileSync(gh + ".log", "utf8");
    expect(log).toMatch(/^pr view --json number,url,title,state,isDraft,baseRefName,headRefName,mergeable,statusCheckRollup,comments,reviews\n$/);
  });

  test("no pull request, gh missing, signed out, no remote, no repository, junk", async () => {
    const none = fakeGh("gh", { stderr: 'no pull requests found for branch "main"\n', code: 1 });
    expect(await prDetails(withRemote, { gh: none })).toEqual({ pr: null, reason: "No pull request for this branch." });
    expect(await prDetails(withRemote, NO_GH())).toEqual({ pr: null, reason: "Install the GitHub CLI (gh) to work with pull requests." });
    const signedOut = fakeGh("gh", { stderr: "To get started with GitHub CLI, please run:  gh auth login\n", code: 4 });
    expect(await prDetails(withRemote, { gh: signedOut })).toEqual({ pr: null, reason: "Not signed in to GitHub. Run `gh auth login` in a terminal." });
    const other = fakeGh("gh", { stderr: "error: could not determine current branch: HEAD is detached\n", code: 1 });
    expect(await prDetails(withRemote, { gh: other })).toEqual({
      pr: null,
      reason: "Could not read the pull request: could not determine current branch: HEAD is detached",
    });
    const junk = fakeGh("gh", { stdout: "<html>" });
    expect(((await prDetails(withRemote, { gh: junk })) as { reason: string }).reason).toMatch(/not understood/);

    // Without a remote or a repository gh is not even started.
    const gh = fakeGh("gh", { stdout: PR_JSON });
    expect(await prDetails(repo("pr-noremote"), { gh })).toEqual({ pr: null, reason: "This repository has no remote." });
    expect(await prDetails(folder("pr-plain"), { gh })).toEqual({ pr: null, reason: "Not a git repository." });
    expect(fs.existsSync(gh + ".log")).toBe(false);
  });

  test("merge: squash by default, never --admin, never deletes the branch", async () => {
    const gh = fakeGh("gh", { stdout: "" });
    expect(await mergePr(withRemote, undefined, { gh })).toEqual({ ok: true, message: "Pull request squashed and merged." });
    expect(await mergePr(withRemote, "rebase", { gh })).toEqual({ ok: true, message: "Pull request rebased and merged." });
    const viaRoute = await handleWorkspaceRouteWith({ gh }, "POST", "/api/git/pr/merge", new URLSearchParams(), { id: "s1", method: "merge" }, meta(withRemote));
    expect(viaRoute).toEqual({ status: 200, data: { ok: true, message: "Pull request merged." } });
    expect(fs.readFileSync(gh + ".log", "utf8")).toBe("pr merge --squash\npr merge --rebase\npr merge --merge\n");
  });

  test("merge failures are messages, a bad method is refused", async () => {
    const conflict = fakeGh("gh", { stderr: "X Pull request #12 is not mergeable: the merge commit cannot be cleanly created.\n", code: 1 });
    const r = await mergePr(withRemote, "squash", { gh: conflict });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/^Could not merge the pull request: .*not mergeable/);
    expect(await mergePr(withRemote, "squash", NO_GH())).toEqual({ ok: false, message: "Install the GitHub CLI (gh) to work with pull requests." });
    expect(await mergePr(repo("merge-noremote"), "squash", { gh: conflict })).toEqual({ ok: false, message: "This repository has no remote." });

    const gh = fakeGh("gh", {});
    for (const method of ["--admin", "admin", "squash --admin", 5, ["squash"]]) {
      const res = await handleWorkspaceRouteWith({ gh }, "POST", "/api/git/pr/merge", new URLSearchParams(), { method }, meta(withRemote));
      expect(res).toEqual({ status: 400, data: { error: "Unknown merge method." } });
    }
    expect(fs.existsSync(gh + ".log")).toBe(false);
  });

  test("parsePrDetails", () => {
    expect(parsePrDetails("")).toBeNull();
    expect(parsePrDetails("[]")).toBeNull();
    expect(parsePrDetails('{"number":"1","url":"https://x/pull/1"}')).toBeNull();
    expect(parsePrDetails('{"number":1,"url":"file:///etc/passwd"}')).toBeNull();
    expect(parsePrDetails('{"number":1,"url":"https://x/pull/1"}')).toEqual({ number: 1, url: "https://x/pull/1", title: "", state: "", draft: false, base: "", head: "", checks: [], feedback: [] });
    const withTalk = parsePrDetails(JSON.stringify({
      number: 2, url: "https://x/pull/2",
      comments: [{ author: { login: "ana" }, body: "please add a test", createdAt: "2026-01-02T00:00:00Z" }, { author: { login: "bot" }, body: "  ", createdAt: "2026-01-01T00:00:00Z" }],
      reviews: [{ author: { login: "bo" }, body: "", state: "CHANGES_REQUESTED", submittedAt: "2026-01-01T00:00:00Z" }, { author: { login: "cy" }, body: "", state: "COMMENTED", submittedAt: "2026-01-03T00:00:00Z" }],
    }));
    expect(withTalk?.feedback).toEqual([
      { author: "bo", body: "", ts: Date.parse("2026-01-01T00:00:00Z"), kind: "review", state: "changes requested" },
      { author: "ana", body: "please add a test", ts: Date.parse("2026-01-02T00:00:00Z"), kind: "comment" },
    ]);
  });
});

// ---------------------------------------------------------------- checkpoints

/** Everything a snapshot must leave alone. */
function fingerprint(root: string): Record<string, string> {
  const index = path.join(root, ".git", "index");
  const files: string[] = [];
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.name === ".git") continue;
      if (e.isDirectory()) walk(child);
      else files.push(`${child}=${e.isSymbolicLink() ? "->" + fs.readlinkSync(path.join(root, child)) : createHash("sha256").update(fs.readFileSync(path.join(root, child))).digest("hex")}:${fs.lstatSync(path.join(root, child)).mode}`);
    }
  };
  walk("");
  return {
    index: fs.existsSync(index) ? createHash("sha256").update(fs.readFileSync(index)).digest("hex") : "none",
    indexMtime: fs.existsSync(index) ? String(fs.statSync(index).mtimeMs) : "none",
    status: execFileSync("git", ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "--ignored"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...ENV, GIT_OPTIONAL_LOCKS: "0" },
    }),
    head: fs.readFileSync(path.join(root, ".git", "HEAD"), "utf8"),
    refs: git(root, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags", "refs/remotes", "refs/stash"),
    stash: git(root, "stash", "list"),
    files: files.sort().join("\n"),
    gitDirExtras: fs.readdirSync(path.join(root, ".git")).filter((n) => /lock|index\./.test(n)).join(","),
  };
}

const cpRefs = (root: string, sid = "s1") => git(root, "for-each-ref", "--format=%(refname)", `refs/maestro/checkpoints/${sid}/`).split("\n").filter(Boolean);
const treeOf = (root: string, ref: string) => git(root, "ls-tree", "-r", "--name-only", ref).split("\n").filter(Boolean);
const tempLeft = () => fs.readdirSync(path.join(tmp, "systmp")).filter((n) => n.startsWith("podyum-index-"));

/** A repository with a commit and with staged, unstaged, untracked and ignored changes on top. */
function busyRepo(name: string): string {
  const root = repo(name);
  write(root, ".gitignore", "*.log\nbuild/\n");
  write(root, "a.txt", "a1\n");
  write(root, "b.txt", "b1\n");
  write(root, "dir/c.txt", "c1\n");
  write(root, "gone.txt", "gone\n");
  write(root, "run.sh", "#!/bin/sh\n");
  fs.chmodSync(path.join(root, "run.sh"), 0o755);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  write(root, "a.txt", "a2 staged\n");
  write(root, "staged-new.txt", "staged new\n");
  git(root, "add", "a.txt", "staged-new.txt");
  write(root, "a.txt", "a3 unstaged on top\n");
  write(root, "b.txt", "b2 unstaged\n");
  fs.rmSync(path.join(root, "gone.txt"));
  write(root, "untracked.txt", "untracked\n");
  write(root, "dir/sub/u.txt", "deep untracked\n");
  write(root, "debug.log", "ignored log\n");
  write(root, "build/out.js", "ignored build\n");
  fs.symlinkSync("a.txt", path.join(root, "link"));
  return root;
}

async function restore(root: string, checkpointId: string, extra: Partial<SessionMeta> = {}): Promise<{ status: number; data: RestoreResult }> {
  const r = await handleWorkspaceRoute("POST", "/api/checkpoints/restore", new URLSearchParams(), { id: "s1", checkpointId }, meta(root, extra));
  return r as { status: number; data: RestoreResult };
}

async function list(root: string, extra: Partial<SessionMeta> = {}): Promise<Checkpoint[]> {
  const r = await handleWorkspaceRoute("GET", "/api/checkpoints", new URLSearchParams({ id: "s1" }), undefined, meta(root, extra));
  expect(r?.status).toBe(200);
  return (r?.data as { checkpoints: Checkpoint[] }).checkpoints;
}

describe("checkpoints: snapshot", () => {
  test("leaves status, index, HEAD, refs, stash and files exactly as they were", async () => {
    const root = busyRepo("cp-snap");
    git(root, "stash", "push", "-q", "--", "b.txt");
    write(root, "b.txt", "b3 after stash\n");
    const before = fingerprint(root);
    expect(await takeCheckpointWith({}, root, "s1", 1, "first message")).toBe(true);
    expect(fingerprint(root)).toEqual(before);
    expect(tempLeft()).toEqual([]);

    // The snapshot is the working tree: staged and unstaged edits, untracked files, no ignored ones, deletions gone.
    const ref = "refs/maestro/checkpoints/s1/1";
    expect(cpRefs(root)).toEqual([ref]);
    expect(treeOf(root, ref)).toEqual([".gitignore", "a.txt", "b.txt", "dir/c.txt", "dir/sub/u.txt", "link", "run.sh", "staged-new.txt", "untracked.txt"]);
    expect(git(root, "show", `${ref}:a.txt`)).toBe("a3 unstaged on top\n");
    expect(git(root, "show", `${ref}:b.txt`)).toBe("b3 after stash\n");
    expect(git(root, "ls-tree", ref, "link", "run.sh")).toMatch(/^120000 blob [0-9a-f]+\tlink\n100755 blob [0-9a-f]+\trun\.sh\n$/);
    expect(git(root, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%P", ref).trim()).toBe(
      `podyum <podyum@localhost>|podyum <podyum@localhost>|${git(root, "rev-parse", "HEAD").trim()}`
    );
    // Not reachable from any branch.
    expect(git(root, "branch", "--contains", ref).trim()).toBe("");

    // The public function does the same, again without a trace.
    await takeCheckpoint(root, "s1", 2, "second");
    expect(fingerprint(root)).toEqual(before);
    expect(cpRefs(root).length).toBe(2);
  });

  test("does not need a git identity or an index, and works before the first commit", async () => {
    const root = repo("cp-fresh");
    write(root, ".gitignore", "secret.env\n");
    write(root, "a.txt", "a\n");
    write(root, "secret.env", "TOKEN=1\n");
    const before = fingerprint(root);
    expect(before.index).toBe("none");
    expect(await takeCheckpointWith({}, root, "s1", 1, "x")).toBe(true);
    expect(fingerprint(root)).toEqual(before);
    expect(treeOf(root, "refs/maestro/checkpoints/s1/1")).toEqual([".gitignore", "a.txt"]);
    expect(git(root, "log", "-1", "--format=%P", "refs/maestro/checkpoints/s1/1").trim()).toBe("");
  });

  test("from a subfolder it still covers the repository; another session has its own list", async () => {
    const root = busyRepo("cp-sub");
    expect(await takeCheckpointWith({}, path.join(root, "dir"), "s1", 1, "x")).toBe(true);
    expect(await takeCheckpointWith({}, root, "s10", 1, "y")).toBe(true);
    expect(treeOf(root, "refs/maestro/checkpoints/s1/1")).toContain("a.txt");
    expect(cpRefs(root, "s1")).toEqual(["refs/maestro/checkpoints/s1/1"]);
    expect(cpRefs(root, "s10")).toEqual(["refs/maestro/checkpoints/s10/1"]);
    expect((await list(root)).length).toBe(1);
  });

  test("never throws: no repository, bad session ids, missing folder, missing git", async () => {
    const plain = folder("cp-plain");
    expect(await takeCheckpointWith({}, plain, "s1", 1, "x")).toBe(false);
    await takeCheckpoint(plain, "s1", 1, "x");
    await takeCheckpoint(path.join(plain, "gone"), "s1", 1, "x");
    const root = busyRepo("cp-bad");
    for (const bad of ["", "../x", "a/b", "a b", ".hidden", "x.lock", "s1\n", "-s", "s".repeat(101)]) {
      expect(isSessionId(bad)).toBe(false);
      expect(await takeCheckpointWith({}, root, bad, 1, "x")).toBe(false);
    }
    expect(await takeCheckpointWith({}, root, undefined as unknown as string, 1, "x")).toBe(false);
    expect(await takeCheckpointWith({ git: path.join(tmp, "no-such-git") }, root, "s1", 1, "x")).toBe(false);
    expect(git(root, "for-each-ref", "refs/maestro").trim()).toBe("");
    expect(isSessionId("s12")).toBe(true);
    expect(isSessionId("3f2a-b_C")).toBe(true);
  });

  test("gives up quietly at the time limit and cleans up", async () => {
    const root = busyRepo("cp-slow");
    const before = fingerprint(root);
    const slow = path.join(folder("slowgit"), "git");
    fs.writeFileSync(slow, `#!/bin/sh\ncase "$*" in *"add -A"*) sleep 20;; esac\nexec git "$@"\n`, { mode: 0o755 });
    const started = Date.now();
    expect(await takeCheckpointWith({ git: slow, limitMs: 400 }, root, "s1", 1, "x")).toBe(false);
    expect(Date.now() - started).toBeLessThan(5_000);
    await new Promise((r) => setTimeout(r, 300));
    expect(tempLeft()).toEqual([]);
    expect(cpRefs(root)).toEqual([]);
    expect(fingerprint(root)).toEqual(before);
  });

  test("a failing git add leaves nothing behind", async () => {
    const root = busyRepo("cp-fail");
    const before = fingerprint(root);
    const broken = path.join(folder("brokengit"), "git");
    fs.writeFileSync(broken, `#!/bin/sh\ncase "$*" in *"add -A"*) echo "fatal: boom" >&2; exit 128;; esac\nexec git "$@"\n`, { mode: 0o755 });
    expect(await takeCheckpointWith({ git: broken }, root, "s1", 1, "x")).toBe(false);
    expect(tempLeft()).toEqual([]);
    expect(cpRefs(root)).toEqual([]);
    expect(fingerprint(root)).toEqual(before);
  });

  test("the label is stored as one short line; odd labels survive", async () => {
    const root = busyRepo("cp-label");
    const odd = 'Fix "the" bug\n\nwith {json: true}, a\ttab, \x1e and \u0000 and 😀';
    await takeCheckpoint(root, "s1", 7, odd);
    await takeCheckpoint(root, "s1", 8, "x".repeat(500));
    await takeCheckpoint(root, "s1", 9, "");
    const cps = await list(root);
    expect(cps.map((c) => [c.id, c.turn])).toEqual([["3", 9], ["2", 8], ["1", 7]]);
    expect(cps[2]?.label).toBe(cleanLabel(odd));
    expect(cps[2]?.label.includes("\n")).toBe(false);
    expect(cps[1]?.label.length).toBe(120);
    expect(cps[0]?.label).toBe("");
    expect(Math.abs((cps[0]?.ts ?? 0) - Date.now())).toBeLessThan(60_000);
  });

  test("retention keeps the newest 50; drop removes them all and only this session's", async () => {
    const root = repo("cp-keep");
    write(root, "a.txt");
    for (let turn = 1; turn <= 53; turn++) expect(await takeCheckpointWith({}, root, "s1", turn, `turn ${turn}`)).toBe(true);
    await takeCheckpoint(root, "s2", 1, "other thread");
    const refs = cpRefs(root);
    expect(refs.length).toBe(50);
    const ids = refs.map((r) => Number(r.split("/").pop())).sort((a, b) => a - b);
    expect(ids[0]).toBe(4);
    expect(ids[49]).toBe(53);
    const cps = await list(root);
    expect(cps.length).toBe(50);
    expect(cps[0]).toMatchObject({ id: "53", turn: 53, label: "turn 53", files: 0 });
    expect(cps[49]).toMatchObject({ id: "4", turn: 4 });
    expect((await restore(root, "1")).data).toEqual({ ok: false, message: "Checkpoint not found. Only the latest 50 of a thread are kept.", restored: 0, removed: 0 });

    await dropCheckpoints(root, "s1");
    expect(cpRefs(root)).toEqual([]);
    expect(cpRefs(root, "s2").length).toBe(1);
    expect(await list(root)).toEqual([]);
    // Never throws.
    await dropCheckpoints(root, "s1");
    await dropCheckpoints(root, "../s2");
    await dropCheckpoints(folder("drop-plain"), "s1");
    await dropCheckpoints(path.join(root, "gone"), "s1");
    expect(cpRefs(root, "s2").length).toBe(1);
  }, 60_000);
});

describe("checkpoints: list", () => {
  test("counts the files that differ from now, without touching anything", async () => {
    const root = busyRepo("cp-list");
    await takeCheckpoint(root, "s1", 1, "one");
    write(root, "a.txt", "changed\n");
    write(root, "brand-new.txt");
    fs.rmSync(path.join(root, "untracked.txt"));
    write(root, "debug.log", "ignored changes do not count\n");
    await takeCheckpoint(root, "s1", 2, "two");
    write(root, "b.txt", "changed too\n");
    const before = fingerprint(root);
    const cps = await list(root);
    expect(cps.map((c) => ({ id: c.id, turn: c.turn, label: c.label, files: c.files }))).toEqual([
      { id: "2", turn: 2, label: "two", files: 1 },
      { id: "1", turn: 1, label: "one", files: 4 },
    ]);
    expect(fingerprint(root)).toEqual(before);
    expect(tempLeft()).toEqual([]);
    expect(await list(folder("cp-list-plain"))).toEqual([]);
    expect(await listCheckpoints(root, "../x")).toEqual([]);
  });
});

describe("checkpoints: restore", () => {
  test("brings back modified and deleted files, removes new ones, leaves ignored files and the index alone", async () => {
    const root = busyRepo("cp-restore");
    await takeCheckpoint(root, "s1", 1, "do the thing");
    const atCheckpoint = fingerprint(root);

    // What an agent turn might do.
    write(root, "a.txt", "agent wrote this\n");
    fs.rmSync(path.join(root, "b.txt"));
    fs.rmSync(path.join(root, "dir"), { recursive: true });
    write(root, "created.txt", "new\n");
    write(root, "newdir/deep/n.txt", "new deep\n");
    write(root, "newdir/keep.log", "ignored file in a new folder\n");
    fs.chmodSync(path.join(root, "run.sh"), 0o644);
    fs.rmSync(path.join(root, "link"));
    write(root, "link", "no longer a link\n");
    write(root, "debug.log", "ignored log, changed\n");
    write(root, "build/out.js", "ignored build, changed\n");
    write(root, "build/more.js", "more\n");
    const indexBefore = fingerprint(root);

    const r = await restore(root, "1");
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ ok: true, message: "Restored checkpoint 1: 6 files written, 2 removed.", restored: 6, removed: 2 });

    const now = fingerprint(root);
    expect(read(root, "a.txt")).toBe("a3 unstaged on top\n");
    expect(read(root, "b.txt")).toBe("b2 unstaged\n");
    expect(read(root, "dir/c.txt")).toBe("c1\n");
    expect(read(root, "dir/sub/u.txt")).toBe("deep untracked\n");
    expect(fs.readlinkSync(path.join(root, "link"))).toBe("a.txt");
    expect(fs.statSync(path.join(root, "run.sh")).mode & 0o111).not.toBe(0);
    expect(exists(root, "created.txt")).toBe(false);
    expect(exists(root, "newdir/deep")).toBe(false);
    // Ignored files stay exactly as the agent left them, and keep their folder alive.
    expect(read(root, "debug.log")).toBe("ignored log, changed\n");
    expect(read(root, "build/out.js")).toBe("ignored build, changed\n");
    expect(read(root, "build/more.js")).toBe("more\n");
    expect(read(root, "newdir/keep.log")).toBe("ignored file in a new folder\n");
    // Index, HEAD, branches, stash: untouched by the restore.
    for (const k of ["index", "indexMtime", "head", "refs", "stash", "gitDirExtras"] as const) expect(now[k]).toBe(indexBefore[k] as string);
    // And git sees the same changes as at the checkpoint (ignored ones aside).
    const noIgnored = (s: string) => s.split("\n").filter((l) => !l.startsWith("!")).join("\n");
    expect(noIgnored(now.status as string)).toBe(noIgnored(atCheckpoint.status as string));
    expect(tempLeft()).toEqual([]);

    // The state from before the restore was saved first...
    const cps = await list(root);
    expect(cps.map((c) => [c.id, c.label, c.files])).toEqual([
      ["2", "Before restoring checkpoint 1", 8],
      ["1", "do the thing", 0],
    ]);
    expect(cps[0]?.turn).toBe(1);

    // ...so the restore can be undone.
    const undo = await restore(root, "2");
    expect(undo.data).toMatchObject({ ok: true, restored: 5, removed: 3 });
    expect(read(root, "a.txt")).toBe("agent wrote this\n");
    expect(exists(root, "b.txt")).toBe(false);
    expect(exists(root, "dir")).toBe(false);
    expect(read(root, "created.txt")).toBe("new\n");
    expect(read(root, "newdir/deep/n.txt")).toBe("new deep\n");
    expect(read(root, "link")).toBe("no longer a link\n");
    expect(fs.lstatSync(path.join(root, "link")).isSymbolicLink()).toBe(false);
    expect(fs.statSync(path.join(root, "run.sh")).mode & 0o111).toBe(0);
    const undone = fingerprint(root);
    expect(undone.files).toBe(indexBefore.files as string);
    expect(undone.index).toBe(indexBefore.index as string);
    expect((await list(root)).map((c) => [c.id, c.files])).toEqual([["3", 8], ["2", 0], ["1", 8]]);
  });

  test("works in a repository with no commits yet", async () => {
    const root = repo("cp-restore-fresh");
    write(root, ".gitignore", "*.log\n");
    write(root, "a.txt", "one\n");
    write(root, "keep.log", "log\n");
    await takeCheckpoint(root, "s1", 1, "start");
    write(root, "a.txt", "two\n");
    write(root, "b.txt", "new\n");
    write(root, "keep.log", "log changed\n");
    expect((await restore(root, "1")).data).toMatchObject({ ok: true, restored: 1, removed: 1 });
    expect(read(root, "a.txt")).toBe("one\n");
    expect(exists(root, "b.txt")).toBe(false);
    expect(read(root, "keep.log")).toBe("log changed\n");
    expect(exists(root, ".git/index")).toBe(false);
    expect((await restore(root, "2")).data).toMatchObject({ ok: true, restored: 2, removed: 0 });
    expect(read(root, "a.txt")).toBe("two\n");
    expect(read(root, "b.txt")).toBe("new\n");
  });

  test("refuses while a turn is running, and changes nothing", async () => {
    const root = busyRepo("cp-active");
    await takeCheckpoint(root, "s1", 1, "x");
    write(root, "a.txt", "mid-turn\n");
    const before = fingerprint(root);
    const r = await restore(root, "1", { activeTurn: true });
    expect(r).toEqual({ status: 200, data: { ok: false, message: "Stop the agent before restoring.", restored: 0, removed: 0 } });
    expect(fingerprint(root)).toEqual(before);
    expect(cpRefs(root).length).toBe(1);
  });

  test("nothing to restore: no changes, and no extra checkpoint is kept", async () => {
    const root = busyRepo("cp-same");
    await takeCheckpoint(root, "s1", 1, "x");
    const before = fingerprint(root);
    expect((await restore(root, "1")).data).toEqual({ ok: true, message: "Nothing to restore: the folder already matches this checkpoint.", restored: 0, removed: 0 });
    expect(fingerprint(root)).toEqual(before);
    expect(cpRefs(root).length).toBe(1);
  });

  test("bad requests", async () => {
    const root = busyRepo("cp-badreq");
    await takeCheckpoint(root, "s1", 1, "x");
    const before = fingerprint(root);
    for (const checkpointId of [undefined, "", 1, "abc", "1/../2", "-1", "01", "1 ", "HEAD"]) {
      const r = await handleWorkspaceRoute("POST", "/api/checkpoints/restore", new URLSearchParams(), { checkpointId }, meta(root));
      expect(r).toEqual({ status: 400, data: { error: "A checkpoint id is required." } });
    }
    expect((await restore(root, "99")).data).toMatchObject({ ok: false, restored: 0, removed: 0 });
    expect((await restore(folder("cp-plain"), "1")).data).toEqual({ ok: false, message: "Checkpoints need a git repository.", restored: 0, removed: 0 });
    const badSession = await handleWorkspaceRoute("POST", "/api/checkpoints/restore", new URLSearchParams(), { checkpointId: "1" }, meta(root, { id: "../s1" }));
    expect(badSession?.status).toBe(400);
    expect(fingerprint(root)).toEqual(before);
    expect(cpRefs(root).length).toBe(1);
  });

  test("a file that became ignored is left alone", async () => {
    const root = repo("cp-ignored-later");
    write(root, "gen/out.txt", "at checkpoint\n");
    write(root, "a.txt", "a\n");
    await takeCheckpoint(root, "s1", 1, "x");
    write(root, ".gitignore", "gen/\n");
    write(root, "gen/out.txt", "ignored now, and changed\n");
    write(root, "a.txt", "changed\n");
    const r = await restore(root, "1");
    expect(r.data.ok).toBe(true);
    expect(r.data.restored).toBe(1);
    expect(r.data.removed).toBe(1); // .gitignore did not exist at the checkpoint
    expect(r.data.message).toMatch(/1 path left alone/);
    expect(read(root, "gen/out.txt")).toBe("ignored now, and changed\n");
    expect(read(root, "a.txt")).toBe("a\n");
  });

  test("an ignored folder in the way of a file is not removed", async () => {
    const root = repo("cp-inway");
    write(root, "cache", "a plain file at the checkpoint\n");
    write(root, "a.txt", "a\n");
    write(root, ".gitignore", "/cache/\n");
    await takeCheckpoint(root, "s1", 1, "x");
    fs.rmSync(path.join(root, "cache"));
    write(root, "cache/data.bin", "precious ignored data\n");
    write(root, "a.txt", "changed\n");
    const r = await restore(root, "1");
    expect(r.data).toMatchObject({ ok: true, restored: 1, removed: 0 });
    expect(read(root, "cache/data.bin")).toBe("precious ignored data\n");
    expect(read(root, "a.txt")).toBe("a\n");
  });

  test("never writes through a symlink that leads out of the folder", async () => {
    const root = repo("cp-symlink");
    const outside = folder("outside");
    write(outside, "f.txt", "outside original\n");
    write(outside, "other.txt", "outside other\n");
    write(root, "d/f.txt", "inside at checkpoint\n");
    write(root, "e/g.txt", "inside g\n");
    write(root, ".gitignore", "/e\n");
    await takeCheckpoint(root, "s1", 1, "x");
    // `d` becomes a link out of the folder (seen by git, so the restore replaces it);
    // `e` becomes an ignored link out of the folder (not in any tree, so it must stay).
    fs.rmSync(path.join(root, "d"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "d"));
    git(root, "add", "-f", "e/g.txt");
    await takeCheckpoint(root, "s1", 2, "with e tracked");
    fs.rmSync(path.join(root, "e"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "e"));

    const r = await restore(root, "2");
    expect(r.data.ok).toBe(true);
    expect(fs.lstatSync(path.join(root, "e")).isSymbolicLink()).toBe(true);
    expect(exists(outside, "g.txt")).toBe(false);

    const r1 = await restore(root, "1");
    expect(r1.data.ok).toBe(true);
    expect(fs.lstatSync(path.join(root, "d")).isDirectory()).toBe(true);
    expect(read(root, "d/f.txt")).toBe("inside at checkpoint\n");
    expect(read(outside, "f.txt")).toBe("outside original\n");
    expect(fs.readdirSync(outside).sort()).toEqual(["f.txt", "other.txt"]);
  });

  test("a nested repository is recorded but never changed", async () => {
    const root = repo("cp-nested");
    write(root, "a.txt", "a\n");
    const nested = path.join(root, "vendor");
    fs.mkdirSync(nested);
    git(nested, "init", "-q", "-b", "main");
    write(nested, "v.txt", "v1\n");
    git(nested, "add", "-A");
    git(nested, "commit", "-qm", "v1");
    expect(await takeCheckpointWith({}, root, "s1", 1, "x")).toBe(true);
    write(nested, "v.txt", "v2\n");
    git(nested, "commit", "-qam", "v2");
    const nestedHead = git(nested, "rev-parse", "HEAD");
    write(root, "a.txt", "changed\n");
    const r = await restore(root, "1");
    expect(r.data).toMatchObject({ ok: true, restored: 1, removed: 0 });
    expect(r.data.message).toMatch(/1 path left alone/);
    expect(read(root, "a.txt")).toBe("a\n");
    expect(read(nested, "v.txt")).toBe("v2\n");
    expect(git(nested, "rev-parse", "HEAD")).toBe(nestedHead);
  });

  test("a failure part-way says so and points at the checkpoint to go back to", async () => {
    const root = busyRepo("cp-partial");
    await takeCheckpoint(root, "s1", 1, "x");
    write(root, "a.txt", "changed\n");
    write(root, "created.txt", "new\n");
    const broken = path.join(folder("brokengit"), "git");
    fs.writeFileSync(broken, `#!/bin/sh\ncase "$*" in *checkout-index*) echo "fatal: disk full" >&2; exit 128;; esac\nexec git "$@"\n`, { mode: 0o755 });
    const r = (await handleWorkspaceRouteWith({ git: broken }, "POST", "/api/checkpoints/restore", new URLSearchParams(), { checkpointId: "1" }, meta(root))) as {
      status: number;
      data: RestoreResult;
    };
    expect(r.status).toBe(200);
    expect(r.data.ok).toBe(false);
    expect(r.data.removed).toBe(1);
    expect(r.data.restored).toBe(0);
    expect(r.data.message).toMatch(/stopped part-way: The files could not be written: disk full\. The folder may be partly restored\. Checkpoint 2 \("Before restoring checkpoint 1"\) holds the state from before/);
    expect(tempLeft()).toEqual([]);
    // Going back works.
    expect((await restore(root, "2")).data).toMatchObject({ ok: true });
    expect(read(root, "a.txt")).toBe("changed\n");
    expect(read(root, "created.txt")).toBe("new\n");
  });

  test("when the current state cannot be saved first, nothing is changed", async () => {
    const root = busyRepo("cp-nosave");
    await takeCheckpoint(root, "s1", 1, "x");
    write(root, "a.txt", "changed\n");
    const before = fingerprint(root);
    const broken = path.join(folder("brokengit"), "git");
    fs.writeFileSync(broken, `#!/bin/sh\ncase "$*" in *"add -A"*) echo "fatal: boom" >&2; exit 128;; esac\nexec git "$@"\n`, { mode: 0o755 });
    const r = await restoreCheckpoint(root, "s1", "1", { git: broken });
    expect(r).toEqual({ ok: false, message: "Nothing was changed: the current state could not be saved first (Could not read the working tree: boom).", restored: 0, removed: 0 });
    expect(fingerprint(root)).toEqual(before);
    expect(cpRefs(root).length).toBe(1);
  });

  test("parsing helpers", () => {
    const z = "0".repeat(40);
    const a = "a".repeat(40);
    expect(parseRawDiff(`:100644 000000 ${a} ${z} D\0gone.txt\0:000000 100644 ${z} ${a} A\0new file.txt\0:100644 100755 ${a} ${a} M\0dir/x\0`)).toEqual([
      { path: "gone.txt", status: "D", oldMode: "100644", newMode: "000000" },
      { path: "new file.txt", status: "A", oldMode: "000000", newMode: "100644" },
      { path: "dir/x", status: "M", oldMode: "100644", newMode: "100755" },
    ]);
    expect(parseRawDiff("")).toEqual([]);
    const refs = [
      `refs/maestro/checkpoints/s1/10\0${a}\0maestro checkpoint {"turn":3,"ts":5,"label":"ten"}\n\x1e`,
      `\nrefs/maestro/checkpoints/s1/2\0${a}\0by hand\n\x1e`,
      `\nrefs/maestro/checkpoints/s1/x\0${a}\0maestro checkpoint {}\n\x1e`,
      `\nrefs/maestro/checkpoints/s11/3\0${a}\0maestro checkpoint {}\n\x1e\n`,
    ].join("");
    expect(parseCheckpointRefs(refs, "s1")).toEqual([
      { n: 2, ref: "refs/maestro/checkpoints/s1/2", sha: a, turn: 0, ts: 0, label: "" },
      { n: 10, ref: "refs/maestro/checkpoints/s1/10", sha: a, turn: 3, ts: 5, label: "ten" },
    ]);
  });
});

// ---------------------------------------------------------------- routing

describe("handleWorkspaceRoute", () => {
  test("paths it does not own, wrong methods, no thread", async () => {
    const root = folder("route");
    const q = new URLSearchParams();
    for (const p of ["/api/git/status", "/api/fs", "/api/fs/", "/api/fs/tree/", "/api/fs/other", "/api/git/logs", "/api/git/pr/close", "/api/checkpoints/1", "/api/files", "toString"]) {
      expect(await handleWorkspaceRoute("GET", p, q, undefined, meta(root))).toBeNull();
    }
    const routes: [string, string][] = [
      ["GET", "/api/fs/tree"],
      ["GET", "/api/fs/file"],
      ["GET", "/api/git/log"],
      ["GET", "/api/git/pr"],
      ["POST", "/api/git/pr/merge"],
      ["GET", "/api/checkpoints"],
      ["POST", "/api/checkpoints/restore"],
      ["GET", "/api/scripts"],
      ["GET", "/api/git/branches"],
      ["POST", "/api/git/switch"],
      ["POST", "/api/open"],
    ];
    for (const [method, p] of routes) {
      // DELETE is not accepted by any workspace route (/api/fs/file alone takes both GET and POST).
      expect(await handleWorkspaceRoute("DELETE", p, q, {}, meta(root))).toEqual({ status: 405, data: { error: "Method not allowed." } });
      expect(await handleWorkspaceRoute(method, p, q, {}, undefined)).toEqual({ status: 404, data: { error: "Thread not found." } });
      expect(await handleWorkspaceRoute(method.toLowerCase(), p, q, {}, undefined)).toEqual({ status: 404, data: { error: "Thread not found." } });
    }
    // `/api/open/apps` answers without a session; a wrong method is still 405.
    expect(await handleWorkspaceRoute("POST", "/api/open/apps", q, {}, undefined)).toEqual({ status: 405, data: { error: "Method not allowed." } });
  });

  test("uses the worktree when the thread has one, and maps errors to statuses", async () => {
    const root = repo("route-wt");
    const elsewhere = folder("route-cwd");
    write(root, "in-worktree.txt", "hello");
    write(elsewhere, "in-cwd.txt", "nope");
    const m = meta(elsewhere, { git: { repo: root, branch: "main", worktree: root, base: "main" } });
    const get = (p: string, q: Record<string, string>) => handleWorkspaceRouteWith(NO_GH(), "GET", p, new URLSearchParams(q), undefined, m);

    expect(await get("/api/fs/tree", { id: "s1" })).toEqual({ status: 200, data: { entries: [{ name: "in-worktree.txt", path: "in-worktree.txt", kind: "file" }], truncated: false } });
    expect(await get("/api/fs/file", { id: "s1", path: "in-worktree.txt" })).toEqual({
      status: 200,
      data: { kind: "text", path: "in-worktree.txt", text: "hello", size: 5, truncated: false, mtime: expect.any(Number) },
    });
    expect(await get("/api/fs/file", { id: "s1" })).toEqual({ status: 400, data: { error: "A file path is required." } });
    expect(await get("/api/fs/file", { path: "../x" })).toEqual({ status: 400, data: { error: "The path must stay inside the working folder." } });
    expect(await get("/api/fs/file", { path: "missing.txt" })).toEqual({ status: 404, data: { error: "File not found." } });
    expect(await get("/api/fs/tree", { path: "missing" })).toEqual({ status: 404, data: { error: "Folder not found." } });
    expect(await get("/api/git/log", { limit: "x" })).toEqual({ status: 400, data: { error: "The limit must be a number from 1 to 300." } });
    expect(await get("/api/git/log", {})).toEqual({ status: 200, data: { commits: [] } });
    expect(await get("/api/git/pr", {})).toEqual({ status: 200, data: { pr: null, reason: "This repository has no remote." } });
    expect(await get("/api/checkpoints", {})).toEqual({ status: 200, data: { checkpoints: [] } });
  });
});

describe("pull request reasons", () => {
  test("a repository whose remote is not GitHub is not reported as signed out", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "podyum-ws-gh-"));
    try {
      const run = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
      run(["init", "-q", "-b", "main"]);
      run(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "one"]);
      run(["remote", "add", "origin", "/nowhere/origin.git"]);
      const gh = path.join(dir, "fake-gh.sh");
      fs.writeFileSync(gh, "#!/bin/sh\necho 'none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`' >&2\nexit 1\n", { mode: 0o755 });
      const meta = { id: "t1", cwd: dir } as SessionMeta;
      const res = await handleWorkspaceRouteWith({ gh }, "GET", "/api/git/pr", new URLSearchParams("id=t1"), undefined, meta);
      expect(res).toEqual({ status: 200, data: { pr: null, reason: "This repository is not on GitHub." } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- save a file

const leftoverTemps = (dir: string) => fs.readdirSync(dir).filter((n) => n.includes("podyum-save") || n.endsWith(".tmp"));

async function saveViaRoute(root: string, body: Record<string, unknown>, extra: Partial<SessionMeta> = {}): Promise<{ status: number; data: unknown }> {
  const r = await handleWorkspaceRoute("POST", "/api/fs/file", new URLSearchParams(), { id: "s1", ...body }, meta(root, extra));
  return r as { status: number; data: unknown };
}

describe("save a file", () => {
  test("round trip: writes the text, returns a new mtime and size, bumps the mtime", async () => {
    const root = folder("save-rt");
    write(root, "a.txt", "old\n");
    const opened = (await readFileContent(root, "a.txt")) as Extract<FileContent, { kind: "text" }>;
    const res = (await saveFile(root, { path: "a.txt", text: "new content\n", baseMtime: opened.mtime })) as SaveResult;
    expect(res.ok).toBe(true);
    expect(res.size).toBe(Buffer.byteLength("new content\n"));
    expect(read(root, "a.txt")).toBe("new content\n");
    const after = (await readFileContent(root, "a.txt")) as Extract<FileContent, { kind: "text" }>;
    expect(after.mtime).toBe(res.mtime);
    expect(leftoverTemps(root)).toEqual([]);

    // Through the route the shape is exactly the contract's.
    const via = await saveViaRoute(root, { path: "a.txt", text: "again\n" });
    expect(via.status).toBe(200);
    expect(via.data).toEqual({ ok: true, mtime: expect.any(Number), size: 6 });
  });

  test("a stale baseMtime is a 409 and leaves the file as it is on disk", async () => {
    const root = folder("save-conflict");
    write(root, "a.txt", "v1\n");
    const opened = (await readFileContent(root, "a.txt")) as Extract<FileContent, { kind: "text" }>;
    // Something else changes the file after it was opened.
    write(root, "a.txt", "v2 from elsewhere\n");
    fs.utimesSync(path.join(root, "a.txt"), new Date(), new Date(Date.now() + 10_000));
    const via = await saveViaRoute(root, { path: "a.txt", text: "v3 mine\n", baseMtime: opened.mtime });
    expect(via).toEqual({ status: 409, data: { error: "The file changed on disk since you opened it." } });
    expect(read(root, "a.txt")).toBe("v2 from elsewhere\n");
    expect(leftoverTemps(root)).toEqual([]);
  });

  test("create rules: new file only with create and an existing parent folder", async () => {
    const root = folder("save-create");
    // Missing file without create is 404.
    expect(await saveViaRoute(root, { path: "new.txt", text: "x\n" })).toEqual({ status: 404, data: { error: "File not found." } });
    // create into a missing parent folder is 404 "Folder not found."
    expect(await saveViaRoute(root, { path: "sub/new.txt", text: "", create: true })).toEqual({ status: 404, data: { error: "Folder not found." } });
    // Once the folder exists, create writes the file (including an empty one).
    fs.mkdirSync(path.join(root, "sub"));
    const made = await saveViaRoute(root, { path: "sub/new.txt", text: "fresh\n", create: true });
    expect(made.status).toBe(200);
    expect(read(root, "sub/new.txt")).toBe("fresh\n");
    const empty = await saveViaRoute(root, { path: "sub/empty.txt", text: "", create: true });
    expect(empty.status).toBe(200);
    expect(read(root, "sub/empty.txt")).toBe("");
  });

  test("refusals: traversal, symlink escape, .git, a folder, a binary target, a binary payload, too large", async () => {
    const root = repo("save-bad");
    const outside = folder("outside");
    write(outside, "secret.txt", "secret\n");
    write(root, "dir/keep.txt", "hi\n");
    write(root, "blob.bin", Uint8Array.from([1, 2, 0, 3]));
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "leak.txt"));

    expect(await saveViaRoute(root, { path: "../x.txt", text: "x" })).toEqual({ status: 400, data: { error: "The path must stay inside the working folder." } });
    expect(await saveViaRoute(root, { path: "leak.txt", text: "x" })).toEqual({ status: 400, data: { error: "The path must stay inside the working folder." } });
    expect((await saveViaRoute(root, { path: ".git/config", text: "x" })).data).toEqual({ error: "The path is not valid." });
    expect((await saveViaRoute(root, { path: "dir", text: "x" })).data).toEqual({ error: "That is a folder, not a file." });
    expect((await saveViaRoute(root, { path: "blob.bin", text: "x" })).data).toEqual({ error: "Only text files can be saved." });
    expect((await saveViaRoute(root, { path: "a.txt", text: "has a \u0000 nul", create: true })).data).toEqual({ error: "Only text files can be saved." });
    expect((await saveViaRoute(root, { path: "a.txt", text: "x".repeat(SAVE_TEXT_MAX + 1), create: true })).data).toEqual({
      error: "The file is too large to save (at most 2,000,000 characters).",
    });
    // Nothing of the above was written, and no temp file was left in any folder.
    expect(exists(root, "a.txt")).toBe(false);
    expect(leftoverTemps(root)).toEqual([]);
    expect(leftoverTemps(path.join(root, "dir"))).toEqual([]);
    expect(read(outside, "secret.txt")).toBe("secret\n");
  });

  test("keeps the file's mode and its exact bytes (CRLF, final newline)", async () => {
    const root = folder("save-mode");
    write(root, "run.sh", "#!/bin/sh\n");
    fs.chmodSync(path.join(root, "run.sh"), 0o755);
    await saveFile(root, { path: "run.sh", text: "#!/bin/sh\necho hi\n" });
    expect(fs.statSync(path.join(root, "run.sh")).mode & 0o777).toBe(0o755);

    write(root, "crlf.txt", "a\r\nb\r\n");
    await saveFile(root, { path: "crlf.txt", text: "x\r\ny\r\nz" });
    expect(fs.readFileSync(path.join(root, "crlf.txt"))).toEqual(Buffer.from("x\r\ny\r\nz"));
    expect(leftoverTemps(root)).toEqual([]);
  });

  test("a truncated (too large to read whole) file cannot be saved", async () => {
    const root = folder("save-trunc");
    write(root, "huge.txt", "a".repeat(TEXT_CAP * 3 + 100)); // over the read cap → the GET was truncated
    expect((await saveViaRoute(root, { path: "huge.txt", text: "small\n" })).data).toEqual({
      error: "This file is too large to edit here, so it cannot be saved.",
    });
  });

  test("writes through an in-folder symlink to its target, keeping the link", async () => {
    const root = folder("save-alias");
    write(root, "real.txt", "a\n");
    fs.symlinkSync(path.join(root, "real.txt"), path.join(root, "alias.txt"));
    await saveFile(root, { path: "alias.txt", text: "through the link\n" });
    expect(read(root, "real.txt")).toBe("through the link\n");
    expect(fs.lstatSync(path.join(root, "alias.txt")).isSymbolicLink()).toBe(true);
  });
});

// ---------------------------------------------------------------- open in another app

function fakeBin(dir: string, name: string): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return p;
}

describe("open in another app", () => {
  test("macOS detection: CLI is preferred, a bundle is the fallback, Finder is always there", async () => {
    const bin = folder("open-bin");
    const apps = folder("open-apps");
    fakeBin(bin, "code");
    fakeBin(bin, "cursor");
    fs.mkdirSync(path.join(apps, "Zed.app")); // only a bundle for zed
    const deps: OpenDeps = { platform: "darwin", pathDirs: [bin], appDirs: [apps], home: apps };
    expect(await listOpenApps(deps)).toEqual([
      { id: "vscode", name: "Visual Studio Code" },
      { id: "cursor", name: "Cursor" },
      { id: "zed", name: "Zed" },
      { id: "finder", name: "Finder" },
    ]);
  });

  test("the exact argv for each app, and the Finder reveal", async () => {
    const root = folder("open-target");
    write(root, "sub/f.txt", "hi\n");
    const bin = folder("open-bin2");
    const apps = folder("open-apps2");
    const codeBin = fakeBin(bin, "code");
    fs.mkdirSync(path.join(apps, "Zed.app"));
    const calls: [string, string[]][] = [];
    const deps: OpenDeps = { platform: "darwin", pathDirs: [bin], appDirs: [apps], home: apps, spawnDetached: (c, a) => calls.push([c, a]) };

    expect(await openInApp(root, "vscode", undefined, deps)).toEqual({ ok: true });
    expect(calls.at(-1)).toEqual([codeBin, [root]]); // the folder itself, no path given
    await openInApp(root, "vscode", "sub/f.txt", deps);
    expect(calls.at(-1)).toEqual([codeBin, [path.join(root, "sub/f.txt")]]);
    await openInApp(root, "zed", undefined, deps); // only a bundle → open -a
    expect(calls.at(-1)).toEqual(["open", ["-a", "Zed", "--", root]]);
    await openInApp(root, "finder", "sub/f.txt", deps);
    expect(calls.at(-1)).toEqual(["open", ["-R", "--", path.join(root, "sub/f.txt")]]);
  });

  test("Linux uses the CLIs and xdg-open; Windows lists nothing", async () => {
    const bin = folder("open-linux");
    const codeBin = fakeBin(bin, "code");
    const xdg = fakeBin(bin, "xdg-open");
    const calls: [string, string[]][] = [];
    const deps: OpenDeps = { platform: "linux", pathDirs: [bin], spawnDetached: (c, a) => calls.push([c, a]) };
    expect(await listOpenApps(deps)).toEqual([
      { id: "vscode", name: "Visual Studio Code" },
      { id: "finder", name: "File manager" },
    ]);
    const root = folder("open-linux-target");
    await openInApp(root, "vscode", undefined, deps);
    expect(calls.at(-1)).toEqual([codeBin, [root]]);
    await openInApp(root, "finder", undefined, deps);
    expect(calls.at(-1)).toEqual([xdg, [root]]);

    expect(await listOpenApps({ platform: "win32" })).toEqual([]);
  });

  test("unknown app, an app that is not installed, a path outside the folder", async () => {
    const root = folder("open-refuse");
    const bin = folder("open-refuse-bin");
    fakeBin(bin, "code");
    const deps: OpenDeps = { platform: "darwin", pathDirs: [bin], appDirs: [folder("empty-apps")], home: folder("empty-home"), spawnDetached: () => {} };
    const err = async (p: Promise<unknown>) => await p.then(() => null).catch((e) => e as Error);
    expect((await err(openInApp(root, "notepad", undefined, deps)))?.message).toBe("That app is not available.");
    expect((await err(openInApp(root, "zed", undefined, deps)))?.message).toBe("Zed is not installed.");
    expect((await err(openInApp(root, "vscode", "../escape", deps)))?.name).toBe("GitInputError");

    // Via the route: unknown app and not-installed are both 400.
    const m = meta(root);
    const r1 = await handleWorkspaceRouteWith({ open: deps }, "POST", "/api/open", new URLSearchParams(), { id: "s1", app: "zed" }, m);
    expect(r1).toEqual({ status: 400, data: { error: "Zed is not installed." } });
    const r2 = await handleWorkspaceRouteWith({ open: deps }, "POST", "/api/open", new URLSearchParams(), { id: "s1" }, m);
    expect(r2).toEqual({ status: 400, data: { error: "Choose an app to open in." } });
  });

  test("GET /api/open/apps answers without a session", async () => {
    const q = new URLSearchParams();
    const res = await handleWorkspaceRouteWith({ open: { platform: "win32" } }, "GET", "/api/open/apps", q, undefined, undefined);
    expect(res).toEqual({ status: 200, data: { apps: [] } });
    const bin = folder("apps-route-bin");
    fakeBin(bin, "cursor");
    const mac = await handleWorkspaceRouteWith({ open: { platform: "darwin", pathDirs: [bin], appDirs: [folder("x")], home: folder("y") } }, "GET", "/api/open/apps", q, undefined, undefined);
    expect(mac).toEqual({ status: 200, data: { apps: [{ id: "cursor", name: "Cursor" }, { id: "finder", name: "Finder" }] } });
  });
});

// ---------------------------------------------------------------- scripts

describe("scripts", () => {
  test("runner by lockfile, npm as the fallback, null without a package.json", async () => {
    const mk = (lock?: string): string => {
      const root = folder("scripts-runner");
      write(root, "package.json", JSON.stringify({ scripts: { build: "tsc" } }));
      if (lock) write(root, lock, "");
      return root;
    };
    expect((await readScripts(mk("bun.lockb"))).runner).toBe("bun");
    expect((await readScripts(mk("bun.lock"))).runner).toBe("bun");
    expect((await readScripts(mk("pnpm-lock.yaml"))).runner).toBe("pnpm");
    expect((await readScripts(mk("yarn.lock"))).runner).toBe("yarn");
    expect((await readScripts(mk("package-lock.json"))).runner).toBe("npm");
    expect((await readScripts(mk())).runner).toBe("npm");
    expect(await readScripts(folder("scripts-none"))).toEqual({ runner: null, scripts: [] });
  });

  test("string scripts only, order kept, malformed package.json is empty", async () => {
    const root = folder("scripts-parse");
    write(root, "package.json", JSON.stringify({ scripts: { build: "tsc", test: "bun test", bad: 5, nested: { a: 1 } } }));
    expect(await readScripts(root)).toEqual({
      runner: "npm",
      scripts: [
        { name: "build", command: "tsc" },
        { name: "test", command: "bun test" },
      ],
    });

    const big: Record<string, string> = {};
    for (let i = 0; i < 250; i++) big[`s${i}`] = "x";
    write(root, "package.json", JSON.stringify({ scripts: big }));
    expect((await readScripts(root)).scripts.length).toBe(200);

    write(root, "package.json", "{ not valid json");
    expect(await readScripts(root)).toEqual({ runner: "npm", scripts: [] });
    write(root, "package.json", JSON.stringify({ name: "x" })); // no scripts field
    expect(await readScripts(root)).toEqual({ runner: "npm", scripts: [] });
  });

  test("via the route", async () => {
    const root = folder("scripts-route");
    write(root, "package.json", JSON.stringify({ scripts: { dev: "node server" } }));
    write(root, "yarn.lock", "");
    const r = await handleWorkspaceRoute("GET", "/api/scripts", new URLSearchParams({ id: "s1" }), undefined, meta(root));
    expect(r).toEqual({ status: 200, data: { runner: "yarn", scripts: [{ name: "dev", command: "node server" }] } });
  });
});

// ---------------------------------------------------------------- branches

/** A repo on `main` that tracks a local "origin/main" and is one commit ahead, plus other branches. */
function branchRepo(name: string): string {
  const root = repo(name);
  write(root, "a.txt", "one\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "one");
  // A configured remote with a tracking ref, so main tracks origin/main without a network.
  git(root, "remote", "add", "origin", "./origin.git");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(root, "branch", "--set-upstream-to=origin/main", "main");
  write(root, "a.txt", "two\n");
  git(root, "commit", "-qam", "two"); // main is now 1 ahead of origin/main
  git(root, "branch", "feature"); // at HEAD, no upstream
  return root;
}

describe("branches: list", () => {
  test("local branches with fields, newest commit first, current marked; worktrees", async () => {
    const root = branchRepo("br-list");
    const wt = path.join(tmp, `br-wt-${++counter}`);
    git(root, "worktree", "add", "-q", wt, "feature");
    const b = await listBranches(root);
    expect(b.isRepo).toBe(true);
    expect(b.current).toBe("main");
    const main = b.branches.find((x) => x.name === "main");
    expect(main).toEqual({ name: "main", current: true, upstream: "origin/main", ahead: 1, behind: 0, lastCommit: expect.any(Number) });
    const feature = b.branches.find((x) => x.name === "feature");
    expect(feature).toEqual({ name: "feature", current: false, lastCommit: expect.any(Number) });
    // sorted by last commit, descending
    const dates = b.branches.map((x) => x.lastCommit ?? 0);
    expect([...dates].sort((p, q) => q - p)).toEqual(dates);
    // worktrees: the main tree first, then the added one on feature
    expect(b.worktrees[0]).toEqual({ path: fs.realpathSync(root), branch: "main", main: true });
    expect(b.worktrees.find((w) => w.path === fs.realpathSync(wt))).toEqual({ path: fs.realpathSync(wt), branch: "feature", main: false });
  });

  test("detached HEAD has no current; outside a repo isRepo is false", async () => {
    const root = branchRepo("br-detached");
    git(root, "checkout", "-q", git(root, "rev-parse", "HEAD").trim());
    const b = await listBranches(root);
    expect(b.current).toBeUndefined();
    expect(b.branches.some((x) => x.current)).toBe(false);
    expect(await listBranches(folder("br-plain"))).toEqual({ isRepo: false, branches: [], worktrees: [] });
  });

  test("parse helpers", () => {
    const line = (h: string, n: string, up = "", tr = "", d = "1700000000") => [h, n, up, tr, d].join("\x1f");
    expect(parseBranches([line("*", "main", "origin/main", "[ahead 2, behind 1]"), line(" ", "dev"), line(" ", "gonebr", "origin/x", "[gone]", "0")].join("\n"))).toEqual([
      { name: "main", current: true, upstream: "origin/main", ahead: 2, behind: 1, lastCommit: 1_700_000_000_000 },
      { name: "dev", current: false, lastCommit: 1_700_000_000_000 },
      { name: "gonebr", current: false, upstream: "origin/x" },
    ]);
    const wt = "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo/wt\nHEAD def\ndetached\n";
    expect(parseWorktrees(wt)).toEqual([
      { path: "/repo", branch: "main", main: true },
      { path: "/repo/wt", main: false },
    ]);
  });
});

describe("branches: switch", () => {
  test("switches to an existing branch and creates one", async () => {
    const root = branchRepo("br-switch");
    expect(await switchBranch(root, "feature", false)).toEqual({ ok: true, message: "Switched to feature." });
    expect(git(root, "symbolic-ref", "--short", "HEAD").trim()).toBe("feature");
    expect(await switchBranch(root, "brand-new", true)).toEqual({ ok: true, message: "Created and switched to brand-new." });
    expect(git(root, "symbolic-ref", "--short", "HEAD").trim()).toBe("brand-new");
  });

  test("git's refusal comes back as ok:false and the tree is left as it was", async () => {
    const root = branchRepo("br-conflict");
    git(root, "checkout", "-q", "-b", "diverge");
    write(root, "a.txt", "diverged\n");
    git(root, "commit", "-qam", "diverge");
    git(root, "checkout", "-q", "main");
    write(root, "a.txt", "uncommitted edit\n"); // would be overwritten by switching to diverge
    const r = await switchBranch(root, "diverge", false);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/overwritten|local changes/i);
    expect(read(root, "a.txt")).toBe("uncommitted edit\n");
    expect(git(root, "symbolic-ref", "--short", "HEAD").trim()).toBe("main");
  });

  test("a branch checked out in another worktree cannot be switched to", async () => {
    const root = branchRepo("br-wt-busy");
    const wt = path.join(tmp, `br-wt-busy-${++counter}`);
    git(root, "worktree", "add", "-q", wt, "feature");
    const r = await switchBranch(root, "feature", false);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/worktree/i);
  });

  test("invalid names and a leading dash are refused before git runs", async () => {
    const root = branchRepo("br-badname");
    for (const name of ["bad..name", "has space", "end.lock", "-foo", "--all", ""]) {
      const r = await switchBranch(root, name, false);
      expect(r).toEqual({ ok: false, message: "That branch name is not valid." });
    }
    expect(git(root, "symbolic-ref", "--short", "HEAD").trim()).toBe("main");
  });

  test("refused while a turn is running, and not a repository", async () => {
    const root = branchRepo("br-active");
    const busy = await handleWorkspaceRoute("POST", "/api/git/switch", new URLSearchParams(), { id: "s1", branch: "feature" }, meta(root, { activeTurn: true }));
    expect(busy).toEqual({ status: 200, data: { ok: false, message: "Stop the agent before switching branches." } });
    expect(git(root, "symbolic-ref", "--short", "HEAD").trim()).toBe("main");
    expect(await switchBranch(folder("br-switch-plain"), "x", false)).toEqual({ ok: false, message: "Not a git repository." });

    const noBranch = await handleWorkspaceRoute("POST", "/api/git/switch", new URLSearchParams(), { id: "s1" }, meta(root));
    expect(noBranch).toEqual({ status: 400, data: { error: "A branch name is required." } });
    const ok = await handleWorkspaceRoute("POST", "/api/git/switch", new URLSearchParams(), { id: "s1", branch: "feature" }, meta(root));
    expect(ok).toEqual({ status: 200, data: { ok: true, message: "Switched to feature." } });
  });
});
