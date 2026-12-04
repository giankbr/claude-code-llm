import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BROWSE_LIMIT, BrowseError, listFolders } from "./browse.ts";

let root = "";

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "podyum-browse-")));
  for (const dir of ["beta", "Alpha", "repo/.git", "repo/src", ".hidden", "many"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, "notes.txt"), "a file, never listed");
  fs.symlinkSync(path.join(root, "beta"), path.join(root, "link-to-beta"));
  fs.symlinkSync(path.join(root, "nowhere"), path.join(root, "broken-link"));
  for (let i = 0; i < BROWSE_LIMIT + 3; i++) fs.mkdirSync(path.join(root, "many", `d${String(i).padStart(4, "0")}`));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const fails = async (run: Promise<unknown>): Promise<BrowseError> => {
  try {
    await run;
  } catch (err) {
    if (err instanceof BrowseError) return err;
    throw err;
  }
  throw new Error("expected a BrowseError");
};

describe("listFolders", () => {
  test.skipIf(process.platform === "win32")("lists folders only, sorted without regard to case, and marks repositories", async () => {
    const r = await listFolders(root);
    expect(r.path).toBe(root);
    expect(r.parent).toBe(path.dirname(root));
    expect(r.repo).toBe(false);
    expect(r.truncated).toBe(false);
    expect(r.entries.map((e) => e.name)).toEqual(["Alpha", "beta", "link-to-beta", "many", "repo"]);
    expect(r.entries.find((e) => e.name === "repo")).toEqual({ name: "repo", path: path.join(root, "repo"), repo: true });
    expect(r.entries.find((e) => e.name === "beta")!.repo).toBe(false);
  });

  test("hidden folders only on request; a repository says so about itself", async () => {
    expect((await listFolders(root, { hidden: true })).entries.map((e) => e.name)).toContain(".hidden");
    const repo = await listFolders(path.join(root, "repo"));
    expect(repo.repo).toBe(true);
    expect(repo.entries.map((e) => e.name)).toEqual(["src"]);
  });

  test.skipIf(process.platform === "win32")("defaults to the home folder and understands ~", async () => {
    expect((await listFolders(undefined, { home: root })).path).toBe(root);
    expect((await listFolders("", { home: root })).path).toBe(root);
    expect((await listFolders("~/repo", { home: root })).path).toBe(path.join(root, "repo"));
    expect((await listFolders("~", { home: root })).home).toBe(root);
  });

  test("the top of the disk has no parent", async () => {
    const top = await listFolders(path.parse(root).root);
    expect(top.parent).toBeNull();
  });

  test("cuts a very large folder and says so", async () => {
    const r = await listFolders(path.join(root, "many"));
    expect(r.entries.length).toBe(BROWSE_LIMIT);
    expect(r.truncated).toBe(true);
  });

  test("refuses what is not a readable folder, in words", async () => {
    expect(await fails(listFolders("relative/path"))).toMatchObject({ status: 400 });
    expect(await fails(listFolders(42))).toMatchObject({ status: 400 });
    expect(await fails(listFolders(path.join(root, "bad\0name")))).toMatchObject({ status: 400 });
    const missing = await fails(listFolders(path.join(root, "nope")));
    expect(missing.status).toBe(404);
    expect(missing.message).toContain("Folder not found");
    const file = await fails(listFolders(path.join(root, "notes.txt")));
    expect(file.status).toBe(400);
    expect(file.message).toContain("not a folder");
  });
});
