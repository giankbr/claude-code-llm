import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHROME_ID, withChrome, BROWSER_ID, browserMode, shotFile, wantsBrowser, withBrowser } from "./agentbrowser.ts";
import type { McpServer } from "./protocol.ts";

test("wantsBrowser spots website work", () => {
  for (const t of ["clone https://stripe.com landing", "tolong amati tiru website ini", "research pricing pages of linear.app", "riset kompetitor", "lihat www.example.com", "screenshot the homepage"]) expect(wantsBrowser(t)).toBe(true);
  for (const t of ["fix the failing test", "git clone the repo then run it", "open http://localhost:3000 and fix the bug", "rename this function"]) expect(wantsBrowser(t)).toBe(false);
});

test("withBrowser adds the browser by mode and skips it when the user has one", () => {
  const shots = mkdtempSync(path.join(os.tmpdir(), "shots-"));
  const mine: McpServer = { id: "pw", name: "pw", enabled: true, command: "npx", args: ["@playwright/mcp@latest"], env: {} };
  expect(withBrowser([], "auto", false, shots)).toEqual([]);
  expect(withBrowser([], "auto", true, shots).map((s) => s.id)).toEqual([BROWSER_ID]);
  expect(withBrowser([], "always", false, shots)[0]!.args).toContain(shots);
  expect(withBrowser([], "off", true, shots)).toEqual([]);
  expect(withBrowser([mine], "always", true, shots)).toEqual([mine]);
  expect(browserMode({})).toBe("auto");
});

test("shotFile only serves images from the shots folder", () => {
  const shots = mkdtempSync(path.join(os.tmpdir(), "shots-"));
  writeFileSync(path.join(shots, "page-1.png"), "x");
  expect(shotFile("page-1.png", shots)).toBe(path.join(shots, "page-1.png"));
  expect(shotFile("../page-1.png", shots)).toBeNull();
  expect(shotFile("notes.txt", shots)).toBeNull();
  expect(shotFile("other.png", shots)).toBeNull();
});

test("your Chrome joins the MCP servers only when turned on", () => {
  const mine = { id: "x", name: "x", enabled: true, command: "x", args: [], env: {} };
  expect(withChrome({ mcpServers: [mine] })).toEqual([mine]);
  expect(withChrome({ mcpServers: [mine], chrome: true }).map((s) => [s.id, s.args.at(-1)])).toEqual([["x", undefined], [CHROME_ID, "--autoConnect"]]);
});
