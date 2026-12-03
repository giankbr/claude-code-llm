import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeSignedOut } from "./catalog.ts";

// Stand-ins for the `claude` CLI: the real one is never asked to do anything here.
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-cat-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function cli(script: string): string {
  const file = path.join(dir, `claude-${++n}`);
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("claudeSignedOut", () => {
  test("signed out: exit code 1 and loggedIn false", async () => {
    const bin = cli(`[ "$1 $2 $3" = "auth status --json" ] || exit 9\necho '{"loggedIn": false, "authMethod": "none"}'\nexit 1`);
    expect(await claudeSignedOut(bin)).toBe(true);
  });

  test("signed in", async () => {
    expect(await claudeSignedOut(cli(`echo '{"loggedIn": true, "authMethod": "claude.ai"}'\nexit 0`))).toBe(false);
  });

  test("anything unclear counts as signed in: the launch decides", async () => {
    // an old CLI that does not know the command
    expect(await claudeSignedOut(cli(`echo "error: unknown command 'auth'" >&2\nexit 1`))).toBe(false);
    // exit code 1 for another reason
    expect(await claudeSignedOut(cli(`echo '{"loggedIn": true}'\nexit 1`))).toBe(false);
    // loggedIn false but a different exit code
    expect(await claudeSignedOut(cli(`echo '{"loggedIn": false}'\nexit 2`))).toBe(false);
    expect(await claudeSignedOut(cli(`echo '{"loggedIn": false}'\nexit 0`))).toBe(false);
    expect(await claudeSignedOut(cli(`echo 'null'\nexit 1`))).toBe(false);
    // missing binary
    expect(await claudeSignedOut(path.join(dir, "no-such-claude"))).toBe(false);
  });

  test("a slow CLI is not waited for", async () => {
    const started = Date.now();
    expect(await claudeSignedOut(cli(`sleep 5\necho '{"loggedIn": false}'\nexit 1`), 200)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("claudeProfiles", () => {
  test("reads CLAUDE_CONFIG_DIR aliases whose folder exists, and skips the rest", async () => {
    const { claudeProfiles } = await import("./catalog.ts");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.join(dir, ".claude-work"));
    const text = [
      "alias claude2='CLAUDE_CONFIG_DIR=$HOME/.claude-work claude'",
      'alias cw="CLAUDE_CONFIG_DIR=~/.claude-work claude" # work',
      "alias claude3='CLAUDE_CONFIG_DIR=$HOME/.claude-gone claude'",
      "alias claude='CLAUDE_CONFIG_DIR=$HOME/.claude-work claude'",
      "alias ll='ls -la'",
      "# alias old='CLAUDE_CONFIG_DIR=$HOME/.claude-work claude'",
    ].join("\n");
    expect(claudeProfiles(text, dir, new Set(["claude"]))).toEqual([
      { id: "claude2", dir: path.join(dir, ".claude-work") },
      { id: "cw", dir: path.join(dir, ".claude-work") },
    ]);
  });
});
