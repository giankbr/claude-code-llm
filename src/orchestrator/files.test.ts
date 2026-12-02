import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileInputError, findFiles, rankFiles, resolvePromptFiles, walkFiles } from "./files.ts";

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-files-")));
const repo = path.join(root, "repo");
const plain = path.join(root, "plain");
const outside = path.join(root, "outside");

function put(base: string, rel: string, text = "x\n"): void {
  mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
  writeFileSync(path.join(base, rel), text);
}

beforeAll(() => {
  for (const d of [repo, plain, outside]) mkdirSync(d);
  put(outside, "secret.txt");

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  put(repo, "README.md");
  put(repo, "src/app.ts");
  put(repo, "src/app/util.ts");
  put(repo, ".gitignore", "ignored/\n*.log\n");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "init");
  put(repo, "src/new.ts"); // untracked
  put(repo, "ignored/big.bin"); // ignored
  put(repo, "debug.log"); // ignored
  symlinkSync(outside, path.join(repo, "link-out"));
  symlinkSync(path.join(outside, "secret.txt"), path.join(repo, "secret-link.txt"));
  symlinkSync(path.join(repo, "README.md"), path.join(repo, "readme-link.md"));

  put(plain, "a.txt");
  put(plain, "docs/guide.md");
  put(plain, ".env");
  put(plain, ".hidden/inside.txt");
  put(plain, "node_modules/pkg/index.js");
  put(plain, ".git/config");
  symlinkSync(outside, path.join(plain, "link-out"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("rankFiles", () => {
  const files = ["src/app.ts", "app/readme.md", "src/app/util.ts", "docs/application-notes.md", "lib/App.tsx", "z.txt"];

  test("a match in the file name ranks above a match in the folder part; shorter paths first", () => {
    expect(rankFiles(files, "app")).toEqual([
      "src/app.ts", // name, 10
      "lib/App.tsx", // name, 11 (case-insensitive)
      "docs/application-notes.md", // name, 25
      "app/readme.md", // folder, 13
      "src/app/util.ts", // folder, 15
    ]);
  });

  test("a query with a slash matches the path", () => {
    expect(rankFiles(files, "src/app")).toEqual(["src/app.ts", "src/app/util.ts"]);
  });

  test("an empty query returns the first 50 as they are; the limit holds for matches too", () => {
    const many = Array.from({ length: 80 }, (_, i) => `dir/file${String(i).padStart(2, "0")}.ts`);
    expect(rankFiles(many, "")).toEqual(many.slice(0, 50));
    expect(rankFiles(many, "   ")).toHaveLength(50);
    expect(rankFiles(many, "file")).toHaveLength(50);
    expect(rankFiles(many, "FILE0")).toHaveLength(10);
    expect(rankFiles(many, "nothing")).toEqual([]);
  });

  test("equal lengths are ordered by name, so the result is stable", () => {
    expect(rankFiles(["b/x.ts", "a/x.ts"], "x")).toEqual(["a/x.ts", "b/x.ts"]);
  });
});

describe("findFiles", () => {
  test("in a git repository: tracked plus untracked files, not the ignored ones", async () => {
    const all = await findFiles(repo, "");
    expect(all).toContain("src/app.ts");
    expect(all).toContain("src/new.ts");
    expect(all).toContain(".gitignore");
    expect(all.some((f) => f.startsWith("ignored/") || f.endsWith(".log"))).toBe(false);
    expect(all.some((f) => f.startsWith(".git/"))).toBe(false);
    // a symlink is listed as itself; nothing below a linked folder shows up
    expect(all.some((f) => f.includes("secret.txt"))).toBe(false);
    expect(await findFiles(repo, "APP")).toEqual(["src/app.ts", "src/app/util.ts"]);
  });

  test("a subfolder of a repository lists paths relative to itself", async () => {
    expect((await findFiles(path.join(repo, "src"), "")).sort()).toEqual(["app.ts", "app/util.ts", "new.ts"]);
  });

  test("outside git: a walk that skips .git, node_modules and hidden folders and follows no symlink", async () => {
    expect(await findFiles(plain, "")).toEqual([".env", "a.txt", "docs/guide.md"]);
    expect(await findFiles(plain, "guide")).toEqual(["docs/guide.md"]);
    // with git missing, a repository is walked the same way
    const walked = await findFiles(path.join(repo, "src", "app"), "", { git: path.join(root, "no-git-here") });
    expect(walked).toEqual(["util.ts"]);
  });

  test("the walk stops at its limit", async () => {
    expect(await walkFiles(plain, 2)).toHaveLength(2);
  });

  test("the list is cached for a moment", async () => {
    const before = await findFiles(plain, "late");
    put(plain, "late.txt");
    expect(await findFiles(plain, "late")).toEqual(before);
  });

  test("bad input", async () => {
    await expect(findFiles(path.join(root, "gone"), "")).rejects.toThrow("The working folder no longer exists.");
    await expect(findFiles(path.join(plain, "a.txt"), "")).rejects.toThrow(FileInputError);
    await expect(findFiles(plain, "x".repeat(501))).rejects.toThrow("too long");
    await expect(findFiles(plain, ["a"])).rejects.toThrow(FileInputError);
    // the query is only ever a filter, never a path
    expect(await findFiles(plain, "../outside")).toEqual([]);
  });
});

describe("resolvePromptFiles", () => {
  test("paths inside the folder are returned normalised, without duplicates", async () => {
    expect(await resolvePromptFiles(repo, ["src/app.ts", "./src/../README.md", "src/app.ts", "src/app"])).toEqual([
      "src/app.ts",
      "README.md",
      "src/app",
    ]);
    expect(await resolvePromptFiles(repo, undefined)).toEqual([]);
    expect(await resolvePromptFiles(repo, [])).toEqual([]);
    // a link that stays inside is fine
    expect(await resolvePromptFiles(repo, ["readme-link.md"])).toEqual(["readme-link.md"]);
  });

  test("a path that leaves the folder is refused and named — also through a symlink", async () => {
    await expect(resolvePromptFiles(repo, ["../outside/secret.txt"])).rejects.toThrow("The path is outside the working folder: ../outside/secret.txt");
    await expect(resolvePromptFiles(repo, ["src/../../outside/secret.txt"])).rejects.toThrow("outside the working folder");
    await expect(resolvePromptFiles(repo, [path.join(outside, "secret.txt")])).rejects.toThrow("must be relative to the working folder");
    await expect(resolvePromptFiles(repo, ["link-out/secret.txt"])).rejects.toThrow("The path is outside the working folder: link-out/secret.txt");
    await expect(resolvePromptFiles(repo, ["secret-link.txt"])).rejects.toThrow("The path is outside the working folder: secret-link.txt");
    await expect(resolvePromptFiles(repo, ["."])).rejects.toThrow("outside the working folder");
  });

  test("a missing file is named; other bad input is refused", async () => {
    await expect(resolvePromptFiles(repo, ["src/app.ts", "src/missing.ts"])).rejects.toThrow("File not found: src/missing.ts");
    await expect(resolvePromptFiles(repo, ["a\0b"])).rejects.toThrow(FileInputError);
    await expect(resolvePromptFiles(repo, [""])).rejects.toThrow(FileInputError);
    await expect(resolvePromptFiles(repo, [7])).rejects.toThrow(FileInputError);
    await expect(resolvePromptFiles(repo, "src/app.ts")).rejects.toThrow("must be a list");
    await expect(resolvePromptFiles(repo, Array.from({ length: 21 }, () => "README.md"))).rejects.toThrow("At most 20 files");
    await expect(resolvePromptFiles(path.join(root, "gone"), ["a"])).rejects.toThrow("The working folder no longer exists.");
  });
});
