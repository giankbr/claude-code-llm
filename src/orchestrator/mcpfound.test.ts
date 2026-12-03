import { expect, test } from "bun:test";
import { readCodexToml, readEntry } from "./mcpfound.ts";

test("server entries of the JSON configs", () => {
  expect(readEntry("Claude", "a", { type: "stdio", command: "/bin/a", args: ["x"], env: { K: "v" } })).toEqual({ key: "Claude:a", name: "a", source: "Claude", kind: "stdio", command: "/bin/a", args: ["x"], env: { K: "v" } });
  expect(readEntry("Claude", "h", { type: "http", url: "https://x/mcp", headers: { A: "secret" } })).toEqual({ key: "Claude:h", name: "h", source: "Claude", kind: "remote", url: "https://x/mcp" });
  expect(readEntry("OpenCode", "o", { type: "local", command: ["/bin/o", "--flag"] })?.args).toEqual(["--flag"]);
  expect(readEntry("Claude", "bad", { args: [] })).toBeUndefined();
});

test("codex toml tables", () => {
  const found = readCodexToml('model = "x"\n[mcp_servers.pencil]\ncommand = "/bin/p"\nargs = [ "--app", "desktop" ]\n[mcp_servers.pencil.env]\nKEY = "v"\n[other]\ncommand = "no"\n');
  expect(found).toEqual([{ key: "Codex:pencil", name: "pencil", source: "Codex", kind: "stdio", command: "/bin/p", args: ["--app", "desktop"], env: { KEY: "v" } }]);
});
