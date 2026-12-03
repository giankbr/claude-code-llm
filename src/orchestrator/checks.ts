import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readScripts } from "./scripts.ts";

export const CHECK_TIMEOUT_MS = 180_000;
export const CHECK_OUTPUT_MAX = 200_000;
export const CHECK_TAIL_LINES = 80;
export const CHECK_TAIL_CHARS = 8000;
export const CHECK_ROUNDS = 2;

const SCRIPT_ORDER = ["typecheck", "type-check", "check-types", "check", "lint", "test"];

const exists = (p: string): Promise<boolean> => fs.promises.access(p).then(() => true, () => false);

export async function detectCheck(folder: string): Promise<string | null> {
  const { runner, scripts } = await readScripts(folder);
  if (runner) {
    for (const name of SCRIPT_ORDER) {
      const found = scripts.find((s) => s.name === name);
      if (!found || /no test specified/i.test(found.command)) continue;
      return `${runner} run ${name}`;
    }
  }
  if (await exists(path.join(folder, "tsconfig.json"))) return runner === "bun" ? "bunx tsc --noEmit" : "npx tsc --noEmit";
  if (await exists(path.join(folder, "Cargo.toml"))) return "cargo check";
  if (await exists(path.join(folder, "go.mod"))) return "go vet ./...";
  return null;
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function outputTail(text: string, lines = CHECK_TAIL_LINES, chars = CHECK_TAIL_CHARS): string {
  const clean = text.replace(ANSI, "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  const all = clean.split("\n");
  let kept = all.slice(-lines).join("\n");
  if (kept.length > chars) kept = kept.slice(-chars);
  return kept.length < clean.length ? `…\n${kept}` : kept;
}

export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_./@%+=:,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export function formatCommand(format: string, paths: readonly string[]): string {
  return [format.trim(), ...paths.map(shellQuote)].join(" ");
}

export type CommandResult = { code: number | null; output: string; timedOut: boolean };

export function runCommand(command: string, cwd: string, timeoutMs = CHECK_TIMEOUT_MS): Promise<CommandResult> {
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
    });
    const take = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > CHECK_OUTPUT_MAX * 2) output = output.slice(-CHECK_OUTPUT_MAX);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    const stop = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    timer.unref();
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 127, output: `${output}\n${err.message}`.slice(-CHECK_OUTPUT_MAX), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? null : code, output: output.slice(-CHECK_OUTPUT_MAX), timedOut });
    });
  });
}

export function checkFixPrompt(command: string, result: CommandResult): string {
  return [
    `The check \`${command}\` failed after your changes (exit code ${result.code}). The last lines of its output:`,
    "```\n" + outputTail(result.output) + "\n```",
    "Fix these errors. Do not make other changes.",
  ].join("\n\n");
}
