import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { copySkills, findSkillDirs, listSkills, parseSkillHead, parseSkillSource, SkillInstallError } from "./skills.ts";

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "podyum-skills-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function skill(dir: string, name: string, description = "Does a thing."): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: >\n  ${description}\n---\n\nBody.\n`);
}

describe("parseSkillHead", () => {
  test("plain, quoted and folded values", () => {
    expect(parseSkillHead('---\nname: "a-b"\ndescription: >\n  one\n  two\n---\n')).toEqual({ name: "a-b", description: "one two" });
    expect(parseSkillHead("no front matter")).toEqual({});
  });
});

describe("parseSkillSource", () => {
  test.skipIf(process.platform === "win32")("folders, owner/repo, GitHub pages and https git URLs", () => {
    expect(parseSkillSource("~/x", "/h")).toEqual({ kind: "dir", dir: "/h/x" });
    expect(parseSkillSource("acme/skills")).toEqual({ kind: "git", url: "https://github.com/acme/skills.git" });
    expect(parseSkillSource("https://github.com/acme/skills/tree/main/skills/review")).toEqual({ kind: "git", url: "https://github.com/acme/skills.git", branch: "main", subpath: "skills/review" });
    expect(parseSkillSource("https://github.com/acme/skills/blob/main/review/SKILL.md")).toEqual({ kind: "git", url: "https://github.com/acme/skills.git", branch: "main", subpath: "review" });
    expect(parseSkillSource("https://example.com/a/b.git")).toEqual({ kind: "git", url: "https://example.com/a/b.git" });
  });
  test("refuses other schemes, credentials and nonsense", () => {
    for (const bad of ["", "git@github.com:a/b.git", "http://github.com/a/b", "https://user:pw@example.com/a.git", "ext::sh -c id", "--upload-pack=x"]) {
      expect(() => parseSkillSource(bad)).toThrow(SkillInstallError);
    }
  });
});

describe("copySkills", () => {
  test.skipIf(process.platform === "win32")("installs every skill found, skips existing ones, and leaves symlinks and .git out", () => {
    const home = path.join(tmp, "home");
    const repo = path.join(tmp, "repo");
    skill(path.join(repo, "skills", "Review Code"), "Review Code!");
    skill(path.join(repo, "skills", "other"), "other");
    mkdirSync(path.join(repo, "skills", "other", ".git"));
    writeFileSync(path.join(repo, "skills", "other", ".git", "config"), "x");
    writeFileSync(path.join(tmp, "secret"), "s");
    symlinkSync(path.join(tmp, "secret"), path.join(repo, "skills", "other", "link"));
    expect(findSkillDirs(repo).map((d) => path.basename(d)).sort()).toEqual(["Review Code", "other"]);

    const first = copySkills(repo, "claude", home);
    expect(first.installed.map((s) => s.name).sort()).toEqual(["other", "review-code"]);
    expect(first.installed[0]?.path.startsWith("~/.claude/skills/")).toBe(true);
    const dest = path.join(home, ".claude", "skills", "other");
    expect(readFileSync(path.join(dest, "SKILL.md"), "utf8")).toContain("name: other");
    expect(existsSync(path.join(dest, ".git"))).toBe(false);
    expect(existsSync(path.join(dest, "link"))).toBe(false);

    const again = copySkills(repo, "claude", home);
    expect(again.installed).toEqual([]);
    expect(again.skipped.map((s) => s.name).sort()).toEqual(["other", "review-code"]);

    expect(copySkills(repo, "shared", home).installed.length).toBe(2);
    expect(listSkills(home).map((s) => `${s.source}:${s.name}`).sort()).toEqual(["Claude:Review Code!", "Claude:other", "Shared:Review Code!", "Shared:other"]);
    expect(() => copySkills(path.join(tmp, "home", ".claude"), "claude", path.join(tmp, "nowhere-else"))).not.toThrow();
    expect(() => copySkills(path.join(tmp, "empty-" + Date.now()), "claude", home)).toThrow(SkillInstallError);
  });
});
