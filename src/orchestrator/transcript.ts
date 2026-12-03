import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SessionMeta } from "./protocol.ts";

/**
 * Structured chat for a session, read from the agent's own transcript.
 *
 * The PTY only gives us a terminal screen. Claude Code also writes every turn
 * to `<config>/projects/<cwd-slug>/<session-id>.jsonl`, so a claude session
 * spawned with a known `--session-id` can be shown as real messages.
 */
export type ChatItem =
  | { kind: "user"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; detail: string; status: "running" | "ok" | "error" };

const MAX_ITEMS = 400;
const DETAIL_MAX = 160;

type Block = {
  type?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
};
type Entry = {
  type?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: { content?: string | Block[] };
};

/** Text Claude Code injects on the user's side that the user never typed. */
export function isInjected(text: string): boolean {
  return /^\s*<(command-|local-command-|system-reminder|task-notification|podyum\b|maestro\b)/.test(text);
}

function oneLine(v: unknown): string {
  const s = typeof v === "string" ? v : "";
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > DETAIL_MAX ? flat.slice(0, DETAIL_MAX - 1) + "…" : flat;
}

/** The one input worth showing next to a tool name. */
function toolDetail(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  for (const key of ["file_path", "path", "command", "pattern", "query", "url", "description", "skill"]) {
    const d = oneLine(input[key]);
    if (d) return d;
  }
  return "";
}

/** Parse transcript JSONL into display items. Pure, so it is tested directly. */
export function parseTranscript(jsonl: string): ChatItem[] {
  const items: ChatItem[] = [];
  const toolById = new Map<string, Extract<ChatItem, { kind: "tool" }>>();

  for (const line of jsonl.split("\n")) {
    if (!line) continue;
    let e: Entry;
    try {
      e = JSON.parse(line) as Entry;
    } catch {
      continue; // a line still being written
    }
    if (e.isSidechain || e.isMeta) continue;
    const content = e.message?.content;

    if (e.type === "user") {
      if (typeof content === "string") {
        if (content.trim() && !isInjected(content)) items.push({ kind: "user", text: content.trim() });
        continue;
      }
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (b.type === "tool_result" && b.tool_use_id) {
          const tool = toolById.get(b.tool_use_id);
          if (tool) tool.status = b.is_error ? "error" : "ok";
        } else if (b.type === "text" && b.text?.trim() && !isInjected(b.text)) {
          items.push({ kind: "user", text: b.text.trim() });
        }
      }
    } else if (e.type === "assistant" && Array.isArray(content)) {
      for (const b of content) {
        if (b.type === "text" && b.text?.trim()) {
          items.push({ kind: "text", text: b.text.trim() });
        } else if (b.type === "tool_use" && b.name) {
          const tool = { kind: "tool" as const, name: b.name, detail: toolDetail(b.input), status: "running" as const };
          items.push(tool);
          if (b.id) toolById.set(b.id, tool);
        }
      }
    }
  }
  return items.length > MAX_ITEMS ? items.slice(-MAX_ITEMS) : items;
}

/** The `--session-id` a claude session was spawned with, if any. */
export function claudeSessionId(meta: Pick<SessionMeta, "agent" | "args">): string | undefined {
  if (meta.agent !== "claude") return undefined;
  const i = meta.args.indexOf("--session-id");
  return i >= 0 ? meta.args[i + 1] : undefined;
}

function projectsDir(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
}

/** Where Claude Code keeps this session's transcript, or undefined if not written yet. */
export function findTranscript(cwd: string, sessionId: string): string | undefined {
  const root = projectsDir();
  const file = `${sessionId}.jsonl`;
  const direct = path.join(root, cwd.replace(/[^a-zA-Z0-9]/g, "-"), file);
  if (existsSync(direct)) return direct;
  // The slug comes from the resolved cwd, which can differ from ours (symlinks).
  try {
    for (const dir of readdirSync(root)) {
      const p = path.join(root, dir, file);
      if (existsSync(p)) return p;
    }
  } catch {
    // no projects dir yet
  }
  return undefined;
}

const cache = new Map<string, { stamp: string; items: ChatItem[] }>();

/**
 * Chat items for a session. `available` is false when the session has no
 * readable transcript (not claude, spawned without a session id, or nothing
 * written yet) and the caller should show the terminal instead.
 */
export function readChat(meta: SessionMeta): { available: boolean; items: ChatItem[] } {
  const sessionId = claudeSessionId(meta);
  if (!sessionId) return { available: false, items: [] };
  const file = findTranscript(meta.cwd, sessionId);
  if (!file) return { available: true, items: [] };
  try {
    const st = statSync(file);
    const stamp = `${st.size}:${st.mtimeMs}`;
    const hit = cache.get(file);
    if (hit && hit.stamp === stamp) return { available: true, items: hit.items };
    const items = parseTranscript(readFileSync(file, "utf8"));
    cache.set(file, { stamp, items });
    return { available: true, items };
  } catch {
    return { available: true, items: [] };
  }
}
