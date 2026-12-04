import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpServer } from "./protocol.ts";
import { defaultSettings, mergeSettings, resolveMcpServers, SettingsError, SettingsStore } from "./settings.ts";

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "podyum-set-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const bad = (patch: unknown): string => {
  try {
    mergeSettings(defaultSettings(), patch);
  } catch (err) {
    expect(err).toBeInstanceOf(SettingsError);
    return (err as Error).message;
  }
  throw new Error("accepted");
};

describe("mergeSettings", () => {
  test("defaults", () => {
    expect(defaultSettings()).toEqual({ textSize: "normal", theme: "dark", notify: { needsYou: true, done: true }, mcpServers: [] });
  });

  test("a partial object changes only what it names; unknown keys are ignored; inputs are not changed", () => {
    const start = defaultSettings();
    const next = mergeSettings(start, { theme: "light", notify: { done: false }, bogus: 1, nested: { x: 1 } });
    expect(next).toEqual({ textSize: "normal", theme: "light", notify: { needsYou: true, done: false }, mcpServers: [] });
    expect(start).toEqual(defaultSettings());
    const again = mergeSettings(next, { textSize: "large", defaultAgent: " claude " });
    expect(again).toEqual({ defaultAgent: "claude", textSize: "large", theme: "light", notify: { needsYou: true, done: false }, mcpServers: [] });
    expect(mergeSettings(again, { defaultAgent: null }).defaultAgent).toBeUndefined();
    expect(mergeSettings(again, { defaultAgent: "" }).defaultAgent).toBeUndefined();
    expect(mergeSettings(again, {}).defaultAgent).toBe("claude");
  });

  test("bad values are rejected with the field's name", () => {
    expect(bad(null)).toBe("The settings must be a JSON object.");
    expect(bad([])).toBe("The settings must be a JSON object.");
    expect(bad({ textSize: "huge" })).toBe('textSize must be "small", "normal" or "large".');
    expect(bad({ theme: 1 })).toBe('theme must be "dark" or "light".');
    expect(bad({ notify: true })).toBe("notify must be an object.");
    expect(bad({ notify: { needsYou: "yes" } })).toBe("notify.needsYou must be true or false.");
    expect(bad({ notify: { done: 0 } })).toBe("notify.done must be true or false.");
    expect(bad({ defaultAgent: 5 })).toBe("defaultAgent must be text.");
    expect(bad({ defaultAgent: "x".repeat(61) })).toContain("defaultAgent");
    expect(bad({ mcpServers: {} })).toBe("mcpServers must be a list.");
    expect(bad({ mcpServers: ["x"] })).toBe("mcpServers[0] must be an object.");
    expect(bad({ mcpServers: [{ name: "", command: "x" }] })).toBe("mcpServers[0].name must be 1 to 60 characters.");
    expect(bad({ mcpServers: [{ name: "n".repeat(61), command: "x" }] })).toBe("mcpServers[0].name must be 1 to 60 characters.");
    expect(bad({ mcpServers: [{ name: "a", command: "  " }] })).toBe("mcpServers[0].command must not be empty.");
    expect(bad({ mcpServers: [{ name: "a" }] })).toBe("mcpServers[0].command must not be empty.");
    expect(bad({ mcpServers: [{ name: "a", command: "x", args: "one" }] })).toBe("mcpServers[0].args must be a list of text values.");
    expect(bad({ mcpServers: [{ name: "a", command: "x", args: ["ok", 2] }] })).toBe("mcpServers[0].args[1] must be text.");
    expect(bad({ mcpServers: [{ name: "a", command: "x", env: [] }] })).toBe("mcpServers[0].env must be an object of text values.");
    expect(bad({ mcpServers: [{ name: "a", command: "x", env: { K: 1 } }] })).toBe("mcpServers[0].env.K must be text.");
    expect(bad({ mcpServers: [{ name: "a", command: "x", env: { "A=B": "1" } }] })).toContain("mcpServers[0].env");
    expect(bad({ mcpServers: [{ name: "a", command: "x", enabled: "no" }] })).toBe("mcpServers[0].enabled must be true or false.");
    expect(bad({ mcpServers: [{ name: "a", command: "x" }, { name: "a", command: "y" }] })).toContain('mcpServers[1].name "a" is used twice');
    expect(bad({ mcpServers: [{ id: "s", name: "a", command: "x" }, { id: "s", name: "b", command: "y" }] })).toContain('mcpServers[1].id "s" is used twice');
    expect(bad({ mcpServers: [{ id: "a b", name: "a", command: "x" }] })).toContain("mcpServers[0].id");
    expect(bad({ mcpServers: Array.from({ length: 31 }, (_, i) => ({ name: `s${i}`, command: "x" })) })).toBe("mcpServers can have at most 30 servers.");
  });

  test("mcpServers is replaced as a whole; ids are generated; defaults are filled in", () => {
    const first = mergeSettings(defaultSettings(), {
      mcpServers: [
        { name: " files ", command: " npx ", args: ["-y", "server"], env: { TOKEN: "secret value" }, extra: true },
        { id: "keep-me", name: "other", command: "/bin/echo", enabled: false },
      ],
    });
    expect(first.mcpServers).toHaveLength(2);
    expect(first.mcpServers[0]).toEqual({ id: expect.stringMatching(/^mcp-[0-9a-f]{8}$/), name: "files", enabled: true, command: "npx", args: ["-y", "server"], env: { TOKEN: "secret value" } });
    expect(first.mcpServers[1]).toEqual({ id: "keep-me", name: "other", enabled: false, command: "/bin/echo", args: [], env: {} });
    const second = mergeSettings(first, { mcpServers: [{ name: "only", command: "x" }] });
    expect(second.mcpServers.map((s) => s.name)).toEqual(["only"]);
    expect(mergeSettings(second, { theme: "light" }).mcpServers).toEqual(second.mcpServers);
    expect(mergeSettings(second, { mcpServers: [] }).mcpServers).toEqual([]);
    expect(mergeSettings(defaultSettings(), { mcpServers: Array.from({ length: 30 }, (_, i) => ({ name: `s${i}`, command: "x" })) }).mcpServers).toHaveLength(30);
  });
});

describe("SettingsStore", () => {
  test.skipIf(process.platform === "win32")("a missing file gives defaults without a log line; a change is saved atomically, readable only by the user", async () => {
    const dir = path.join(tmp, "a", "nested");
    const file = path.join(dir, "settings.json");
    const lines: string[] = [];
    const store = new SettingsStore(file, (l) => lines.push(l));
    expect(store.get()).toEqual(defaultSettings());
    expect(lines).toEqual([]);
    expect(existsSync(file)).toBe(false);

    const saved = await store.set({ theme: "light", mcpServers: [{ name: "m", command: "node", env: { A: "b" } }] });
    expect(saved.theme).toBe("light");
    expect(store.get()).toBe(saved);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(saved);
    expect(readdirSync(dir)).toEqual(["settings.json"]);

    expect(new SettingsStore(file, (l) => lines.push(l)).get()).toEqual(saved);
    expect(lines).toEqual([]);
  });

  test("accent: a #rrggbb colour is kept (lower-cased), cleared by null/\"\", and a bad value refused", () => {
    expect(mergeSettings(defaultSettings(), { accent: "#0D74CE" }).accent).toBe("#0d74ce");
    const withAccent = mergeSettings(defaultSettings(), { accent: "#7c4ddb" });
    expect(mergeSettings(withAccent, { theme: "light" }).accent).toBe("#7c4ddb");
    expect(mergeSettings(withAccent, { accent: null }).accent).toBeUndefined();
    expect(mergeSettings(withAccent, { accent: "" }).accent).toBeUndefined();
    expect(bad({ accent: "0d74ce" })).toContain("accent");
    expect(bad({ accent: "#fff" })).toContain("accent");
    expect(bad({ accent: "red" })).toContain("accent");
  });

  test("ui: keys merge one by one, null resets a key, and bad values are refused by name", () => {
    const a = mergeSettings(defaultSettings(), { ui: { statusBar: "neutral", termFontSize: 13.2 } });
    expect(a.ui).toEqual({ statusBar: "neutral", termFontSize: 13 });
    const b = mergeSettings(a, { ui: { bubble: "neutral", sendKey: "mod-enter" } });
    expect(b.ui).toEqual({ statusBar: "neutral", termFontSize: 13, bubble: "neutral", sendKey: "mod-enter" });
    expect(mergeSettings(b, { theme: "light" }).ui).toEqual(b.ui);
    expect(mergeSettings(b, { ui: { font: "system", monoFont: "jetbrains" } }).ui).toMatchObject({ font: "system", monoFont: "jetbrains" });
    expect(bad({ ui: { font: "comic" } })).toContain("ui.font");
    expect(mergeSettings(b, { ui: { monoFont: "custom", monoFontName: " Dank Mono " } }).ui).toMatchObject({ monoFont: "custom", monoFontName: "Dank Mono" });
    expect(mergeSettings(b, { ui: { font: "custom", fontName: "Geist" } }).ui).toMatchObject({ font: "custom", fontName: "Geist" });
    expect(bad({ ui: { fontName: "a;b" } })).toContain("ui.fontName");
    expect(bad({ ui: { monoFontName: "x\"; } body { display:none" } })).toContain("ui.monoFontName");
    expect(mergeSettings(b, { ui: { statusBar: null } }).ui?.statusBar).toBeUndefined();
    expect(mergeSettings(a, { ui: { statusBar: null, termFontSize: null } }).ui).toBeUndefined();
    expect(mergeSettings(b, { ui: null }).ui).toBeUndefined();
    expect(mergeSettings(defaultSettings(), { ui: { unknown: 1 } }).ui).toBeUndefined();
    expect(bad({ ui: { statusBar: "pink" } })).toContain("ui.statusBar");
    expect(bad({ ui: { termFontSize: 40 } })).toContain("ui.termFontSize");
    expect(bad({ ui: { sendKey: "tab" } })).toContain("ui.sendKey");
    expect(bad({ ui: [] })).toContain("ui");
  });

  test("a bad change is refused and nothing is written", async () => {
    const file = path.join(tmp, "b.json");
    const store = new SettingsStore(file, () => {});
    await store.set({ textSize: "small" });
    const before = readFileSync(file, "utf8");
    await expect(store.set({ theme: "blue" })).rejects.toBeInstanceOf(SettingsError);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(store.get().textSize).toBe("small");
    await Promise.all([store.set({ theme: "light" }), store.set({ notify: { done: false } }), store.set({ defaultAgent: "codex" })]);
    expect(store.get()).toMatchObject({ theme: "light", textSize: "small", defaultAgent: "codex", notify: { needsYou: true, done: false } });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(store.get());
  });

  test("a broken or invalid file gives defaults plus a log line, and is replaced by the next save", async () => {
    for (const [name, content] of [["broken.json", "{ not json"], ["invalid.json", JSON.stringify({ theme: "pink" })], ["list.json", "[]"]] as const) {
      const file = path.join(tmp, name);
      writeFileSync(file, content);
      const lines: string[] = [];
      const store = new SettingsStore(file, (l) => lines.push(l));
      expect(store.get()).toEqual(defaultSettings());
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(file);
      await store.set({ theme: "light" });
      expect(JSON.parse(readFileSync(file, "utf8")).theme).toBe("light");
    }
  });

  test.skipIf(process.platform === "win32")("a file that cannot be written is an error for the caller, and the old settings stay", async () => {
    if (process.getuid?.() === 0) return;
    const dir = path.join(tmp, "ro");
    const file = path.join(dir, "settings.json");
    const store = new SettingsStore(file, () => {});
    await store.set({ theme: "light" });
    chmodSync(dir, 0o500);
    try {
      await expect(store.set({ theme: "dark" })).rejects.toThrow(/^Could not save the settings/);
      expect(store.get().theme).toBe("light");
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe("resolveMcpServers", () => {
  const server = (over: Partial<McpServer>): McpServer => ({ id: "i", name: "n", enabled: true, command: "node", args: [], env: {}, ...over });

  test.skipIf(process.platform === "win32")("enabled servers get an absolute command and ACP's env shape; missing commands are skipped; disabled ones are left out", () => {
    const bin = path.join(tmp, "bin");
    const tool = path.join(bin, "my-tool");
    rmSync(bin, { recursive: true, force: true });
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(path.join(bin, "sub"), { recursive: true });
    writeFileSync(tool, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(path.join(bin, "sub", "rel"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(path.join(bin, "plain.txt"), "not executable", { mode: 0o644 });

    const { servers, skipped } = resolveMcpServers(
      [
        server({ name: "by-path", command: "my-tool", args: ["--x", "y z"], env: { A: "1", B: "two words" } }),
        server({ name: "absolute", command: tool }),
        server({ name: "relative", command: "./sub/rel" }),
        server({ name: "off", command: "my-tool", enabled: false }),
        server({ name: "gone", command: "no-such-tool-xyz" }),
        server({ name: "gone-abs", command: path.join(bin, "nope") }),
        server({ name: "not-exec", command: path.join(bin, "plain.txt") }),
      ],
      bin,
      bin
    );
    expect(servers).toEqual([
      { name: "by-path", command: tool, args: ["--x", "y z"], env: [{ name: "A", value: "1" }, { name: "B", value: "two words" }] },
      { name: "absolute", command: tool, args: [], env: [] },
      { name: "relative", command: path.join(bin, "sub", "rel"), args: [], env: [] },
    ]);
    expect(servers.every((s) => path.isAbsolute(s.command))).toBe(true);
    expect(skipped).toEqual([
      { name: "gone", command: "no-such-tool-xyz" },
      { name: "gone-abs", command: path.join(bin, "nope") },
      { name: "not-exec", command: path.join(bin, "plain.txt") },
    ]);
  });
});

describe("saved prompts", () => {
  test("a patch replaces the list, names are lowercased, an empty list removes it", () => {
    const a = mergeSettings(defaultSettings(), { prompts: [{ name: "Review-PR", body: " look at {file} " }] });
    expect(a.prompts).toEqual([{ name: "review-pr", body: "look at {file}" }]);
    expect(mergeSettings(a, { theme: "light" }).prompts).toEqual(a.prompts);
    expect(mergeSettings(a, { prompts: [] }).prompts).toBeUndefined();
  });
  test("bad names, duplicates and empty bodies are refused", () => {
    expect(() => mergeSettings(defaultSettings(), { prompts: [{ name: "a b", body: "x" }] })).toThrow(SettingsError);
    expect(() => mergeSettings(defaultSettings(), { prompts: [{ name: "a", body: "x" }, { name: "A", body: "y" }] })).toThrow(/Two prompts/);
    expect(() => mergeSettings(defaultSettings(), { prompts: [{ name: "a", body: "  " }] })).toThrow(/empty/);
    expect(() => mergeSettings(defaultSettings(), { prompts: "x" })).toThrow(SettingsError);
  });
});
