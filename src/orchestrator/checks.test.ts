import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkFixPrompt, detectCheck, formatCommand, outputTail, runCommand, shellQuote } from "./checks.ts";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "podyum-checks-"));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

function folder(name: string, files: Record<string, string>): string {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
  return dir;
}
const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });

test("a typecheck script wins over check, lint and test", async () => {
  expect(await detectCheck(folder("all", { "package.json": pkg({ test: "bun test", lint: "eslint .", check: "x", typecheck: "tsc --noEmit" }), "bun.lock": "" }))).toBe("bun run typecheck");
  expect(await detectCheck(folder("check", { "package.json": pkg({ test: "vitest", lint: "eslint .", check: "svelte-check" }), "pnpm-lock.yaml": "" }))).toBe("pnpm run check");
  expect(await detectCheck(folder("lint", { "package.json": pkg({ test: "jest", lint: "eslint ." }) }))).toBe("npm run lint");
  expect(await detectCheck(folder("test", { "package.json": pkg({ test: "jest" }), "yarn.lock": "" }))).toBe("yarn run test");
});

test("tsconfig without a script, the npm placeholder test is ignored", async () => {
  expect(await detectCheck(folder("ts", { "package.json": pkg({ test: 'echo "Error: no test specified" && exit 1' }), "tsconfig.json": "{}" }))).toBe("npx tsc --noEmit");
  expect(await detectCheck(folder("ts-bun", { "package.json": pkg({ dev: "bun run x" }), "bun.lockb": "", "tsconfig.json": "{}" }))).toBe("bunx tsc --noEmit");
  expect(await detectCheck(folder("placeholder", { "package.json": pkg({ test: 'echo "Error: no test specified" && exit 1' }) }))).toBeNull();
});

test("rust, go and unknown folders", async () => {
  expect(await detectCheck(folder("rust", { "Cargo.toml": "[package]" }))).toBe("cargo check");
  expect(await detectCheck(folder("go", { "go.mod": "module x" }))).toBe("go vet ./...");
  expect(await detectCheck(folder("py", { "pyproject.toml": "[project]" }))).toBeNull();
  expect(await detectCheck(folder("empty", {}))).toBeNull();
});

test("the output tail keeps the last lines, drops colours and caps the size", () => {
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
  const tail = outputTail(lines);
  expect(tail.startsWith("…\nline 120\n")).toBe(true);
  expect(tail.endsWith("line 199")).toBe(true);
  expect(outputTail("\x1b[31merror\x1b[0m TS2322\r\n\n")).toBe("error TS2322");
  const wide = outputTail("x".repeat(50_000), 80, 8000);
  expect(wide.length).toBe(8002);
  expect(outputTail("a\nb\nc", 2)).toBe("…\nb\nc");
});

test("format paths are quoted for the shell", () => {
  expect(shellQuote("src/a.ts")).toBe("src/a.ts");
  expect(shellQuote("it's here.ts")).toBe(`'it'\\''s here.ts'`);
  expect(formatCommand(" npx prettier --write ", ["a.ts", "b c.ts", "$(rm).ts"])).toBe("npx prettier --write a.ts 'b c.ts' '$(rm).ts'");
});

test.skipIf(process.platform === "win32")("a command reports its exit code and output, and a slow one is stopped", async () => {
  const dir = folder("run", {});
  const ok = await runCommand("echo hi; echo oops >&2; exit 3", dir, 10_000);
  expect(ok.code).toBe(3);
  expect(ok.timedOut).toBe(false);
  expect(ok.output).toContain("hi");
  expect(ok.output).toContain("oops");
  const slow = await runCommand("sleep 5", dir, 200);
  expect(slow.timedOut).toBe(true);
  expect(slow.code).toBeNull();
  const prompt = checkFixPrompt("npm run lint", { code: 1, output: "src/a.ts:1 error\n", timedOut: false });
  expect(prompt).toContain("`npm run lint` failed");
  expect(prompt).toContain("src/a.ts:1 error");
  expect(prompt).toContain("Do not make other changes.");
});
