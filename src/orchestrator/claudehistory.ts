// Conversations of the Claude CLI on this machine, read from its own logs
// (`<config dir>/projects/<folder>/<session id>.jsonl`), so one can be brought
// into Podyum as a thread and continued. Read-only: a log is never changed.
import { createReadStream } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { ThreadItem } from "./protocol.ts";
import { isInjected } from "./transcript.ts";
import { logRoots } from "./usage.ts";

export type ClaudeConversation = {
  sessionId: string;
  /** The folder the conversation ran in, with "~" for the home folder. */
  cwd: string;
  /** The first thing the user said, cut to one line. */
  title: string;
  /** When the log last changed. */
  updatedAt: number;
  /** Size of the log in bytes: a rough measure of how long the conversation is. */
  size: number;
  /** The thread that already holds this conversation, if any. */
  threadId?: string;
};

export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEAD_BYTES = 256 * 1024;
const TITLE_MAX = 90;
/** The most items an imported thread shows; the agent itself still has the whole conversation. */
export const IMPORT_MAX_ITEMS = 400;
const TEXT_MAX = 40_000;
const DETAIL_MAX = 160;

type Block = { type?: string; text?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; is_error?: boolean };
type Entry = { type?: string; isSidechain?: boolean; isMeta?: boolean; cwd?: unknown; timestamp?: unknown; message?: { content?: string | Block[] } };

const oneLine = (s: string, max: number): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
};

/** What the user typed in one log entry: injected text and tool results are not it. */
function userTexts(e: Entry): string[] {
  if (e.type !== "user" || e.isSidechain || e.isMeta) return [];
  const content = e.message?.content;
  const texts = typeof content === "string" ? [content] : Array.isArray(content) ? content.filter((b) => b.type === "text").map((b) => b.text ?? "") : [];
  return texts.map((t) => t.trim()).filter((t) => t && !isInjected(t));
}

/** The folder and the first user message found in the start of a log. */
export function parseHead(text: string): { cwd: string; title: string } {
  let cwd = "", title = "";
  for (const line of text.split("\n")) {
    if (!line) continue;
    let e: Entry;
    try { e = JSON.parse(line) as Entry; } catch { continue; } // the cut-off last line
    if (!cwd && typeof e.cwd === "string") cwd = e.cwd;
    if (!title) title = oneLine(userTexts(e)[0] ?? "", TITLE_MAX);
    if (cwd && title) break;
  }
  return { cwd, title };
}

const TOOL_KIND: Record<string, string> = {
  Read: "read", NotebookRead: "read", Edit: "edit", MultiEdit: "edit", Write: "edit", NotebookEdit: "edit",
  Bash: "execute", Grep: "search", Glob: "search", WebSearch: "search", WebFetch: "fetch", Task: "think", Agent: "think",
};

function toolDetail(input: Record<string, unknown> | undefined): string {
  for (const key of ["file_path", "path", "command", "pattern", "query", "url", "description", "skill"]) {
    const v = input?.[key];
    if (typeof v === "string" && v.trim()) return oneLine(v, DETAIL_MAX);
  }
  return "";
}

export type ParsedLog = { cwd: string; title: string; firstAt: number; lastAt: number; items: ThreadItem[]; dropped: number };

/** Turn the lines of a log into thread items. Only the last `max` are kept; `dropped` says how many were left out. */
export function parseLog(lines: Iterable<string>, max = IMPORT_MAX_ITEMS): ParsedLog {
  const p = logParser(max);
  for (const line of lines) p.feed(line);
  return p.done();
}

/** The same, one line at a time, so a log of hundreds of megabytes is never held in memory. */
function logParser(max: number): { feed(line: string): void; done(): ParsedLog } {
  let items: ThreadItem[] = [];
  let dropped = 0;
  const toolById = new Map<string, Extract<ThreadItem, { kind: "tool" }>>();
  let cwd = "", title = "", firstAt = 0, lastAt = 0, n = 0;
  const clip = (t: string) => (t.length > TEXT_MAX ? t.slice(0, TEXT_MAX) + " …" : t);
  const feed = (line: string): void => {
    if (!line) return;
    let e: Entry;
    try { e = JSON.parse(line) as Entry; } catch { return; }
    if (!cwd && typeof e.cwd === "string") cwd = e.cwd;
    if (e.isSidechain || e.isMeta) return;
    const parsed = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
    const ts = Number.isFinite(parsed) ? parsed : lastAt;
    if (Number.isFinite(parsed)) { firstAt ||= parsed; lastAt = Math.max(lastAt, parsed); }
    const base = () => ({ id: `i${++n}`, rev: n, ts });
    const content = e.message?.content;
    if (e.type === "user") {
      for (const text of userTexts(e)) {
        if (!title) title = oneLine(text, TITLE_MAX);
        items.push({ ...base(), kind: "message", role: "user", text: clip(text), streaming: false });
      }
      for (const b of Array.isArray(content) ? content : []) {
        const tool = b.type === "tool_result" && b.tool_use_id ? toolById.get(b.tool_use_id) : undefined;
        if (tool) { tool.status = b.is_error ? "failed" : "completed"; toolById.delete(b.tool_use_id!); }
      }
    } else if (e.type === "assistant" && Array.isArray(content)) {
      for (const b of content) {
        if (b.type === "text" && b.text?.trim()) {
          items.push({ ...base(), kind: "message", role: "agent", text: clip(b.text.trim()), streaming: false });
        } else if (b.type === "tool_use" && b.name) {
          // A tool with no result in the log was cut off: it did not finish.
          const tool: Extract<ThreadItem, { kind: "tool" }> = { ...base(), kind: "tool", title: b.name, toolKind: TOOL_KIND[b.name] ?? "other", status: "failed", detail: toolDetail(b.input), content: [] };
          items.push(tool);
          if (b.id) toolById.set(b.id, tool);
        }
      }
    }
    if (items.length > max * 2) { dropped += items.length - max; items = items.slice(-max); }
  };
  const done = (): ParsedLog => {
    if (items.length > max) { dropped += items.length - max; items = items.slice(-max); }
    return { cwd, title, firstAt, lastAt, items, dropped };
  };
  return { feed, done };
}

type LogFile = { file: string; sessionId: string; mtimeMs: number; size: number };

/** Every conversation log under the Claude config folders, newest first. */
async function logFiles(home: string): Promise<LogFile[]> {
  const out = new Map<string, LogFile>();
  for (const root of await logRoots(home)) {
    let dirs: string[] = [];
    try { dirs = await readdir(root); } catch { continue; }
    for (const dir of dirs) {
      let names: string[] = [];
      try { names = await readdir(path.join(root, dir)); } catch { continue; }
      for (const name of names) {
        const sessionId = name.endsWith(".jsonl") ? name.slice(0, -6) : "";
        if (!SESSION_ID.test(sessionId)) continue;
        const file = path.join(root, dir, name);
        try {
          const st = await stat(file);
          const had = out.get(sessionId);
          if (st.isFile() && st.size > 0 && (!had || st.mtimeMs > had.mtimeMs)) out.set(sessionId, { file, sessionId, mtimeMs: st.mtimeMs, size: st.size });
        } catch { /* gone */ }
      }
    }
  }
  return [...out.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function readHead(file: string): Promise<string> {
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally { await fh.close(); }
}

/** The most recent conversations, newest first. One with no message from the user is left out. */
export async function listClaudeConversations(limit = 80, home = os.homedir()): Promise<ClaudeConversation[]> {
  const tilde = (p: string) => (p === home || p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p);
  const out: ClaudeConversation[] = [];
  for (const f of await logFiles(home)) {
    if (out.length >= limit) break;
    let head: { cwd: string; title: string };
    try { head = parseHead(await readHead(f.file)); } catch { continue; }
    if (!head.title || !head.cwd) continue;
    if (/^You are (working as "|taking over this conversation)/.test(head.title)) continue; // a role or handoff session Podyum started itself
    out.push({ sessionId: f.sessionId, cwd: tilde(head.cwd), title: head.title, updatedAt: Math.round(f.mtimeMs), size: f.size });
  }
  return out;
}

/** Read one conversation in full. Undefined when no log has that id. */
export async function readClaudeConversation(sessionId: string, home = os.homedir()): Promise<ParsedLog | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined;
  const found = (await logFiles(home)).find((f) => f.sessionId === sessionId);
  if (!found) return undefined;
  const p = logParser(IMPORT_MAX_ITEMS);
  const rl = createInterface({ input: createReadStream(found.file, { encoding: "utf8" }), crlfDelay: Infinity });
  try { for await (const line of rl) p.feed(line); } finally { rl.close(); }
  return p.done();
}
