import { execFile } from "node:child_process";
import os from "node:os";
import { claudeConfigDir, which } from "./catalog.ts";

const ASK_MAX = 600;
const ANSWER_MAX = 400;
const TITLE_MAX = 60;

export function titlePrompt(ask: string, answer: string): string {
  const cut = (t: string, n: number) => t.replace(/\s+/g, " ").trim().slice(0, n);
  return [
    "Write a title of 2 to 6 words for this coding conversation, in the language of the request.",
    "Reply with the title only: no quotes, no period, no markdown.",
    "",
    `Request: ${cut(ask, ASK_MAX)}`,
    answer.trim() ? `Reply: ${cut(answer, ANSWER_MAX)}` : "",
  ].join("\n");
}

export function cleanTitle(raw: string): string | undefined {
  const line = raw.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const t = line.replace(/^(title:\s*)/i, "").replace(/^[#*\s"'`“”]+|[*\s"'`“”.]+$/g, "").trim();
  if (t.length < 2 || t.length > TITLE_MAX * 2) return undefined;
  return t.length > TITLE_MAX ? t.slice(0, TITLE_MAX - 1).trimEnd() + "…" : t;
}

export function aiTitle(ask: string, answer: string, timeoutMs = 45_000): Promise<string | undefined> {
  const bin = which("claude");
  if (!bin) return Promise.resolve(undefined);
  const env: NodeJS.ProcessEnv = { ...process.env };
  const dir = claudeConfigDir();
  if (dir) env.CLAUDE_CONFIG_DIR = dir;
  else delete env.CLAUDE_CONFIG_DIR;
  const args = ["-p", titlePrompt(ask, answer), "--model", "haiku", "--no-session-persistence", "--tools", ""];
  return new Promise((resolve) => {
    const child = execFile(bin, args, { cwd: os.tmpdir(), env, timeout: timeoutMs, maxBuffer: 64 * 1024 }, (err, out) => resolve(err ? undefined : cleanTitle(String(out))));
    child.stdin?.end();
    child.on("error", () => resolve(undefined));
  });
}
