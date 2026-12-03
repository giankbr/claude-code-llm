import type { ConfigOption, Role, ThreadItem } from "../protocol.ts";

export const PREFACE_MAX = 60_000;
export const RESULT_MAX = 6000;

const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max).trimEnd() + " …" : text);

export function mentionedRole(text: string, roles: readonly Role[]): { role: Role; rest: string } | undefined {
  const m = /^\s*@([a-z0-9][a-z0-9_-]*)\s+([\s\S]+)$/i.exec(text);
  if (!m) return undefined;
  const id = (m[1] ?? "").toLowerCase();
  const role = roles.find((r) => r.id === id);
  const rest = (m[2] ?? "").trim();
  return role && rest ? { role, rest } : undefined;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function whenWords(when: string | undefined): string[] {
  return (when ?? "").split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
}

export function pickRole(roles: readonly Role[], text: string): Role | undefined {
  const lower = text.toLowerCase();
  let best: Role | undefined;
  let bestScore = 0;
  for (const role of roles) {
    let score = 0;
    for (const word of whenWords(role.when)) {
      if (new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRe(word)}($|[^\\p{L}\\p{N}_])`, "u").test(lower)) score++;
    }
    if (score > bestScore) {
      best = role;
      bestScore = score;
    }
  }
  return best;
}

type Message = Extract<ThreadItem, { kind: "message" }>;
const isSpoken = (i: ThreadItem): i is Message => i.kind === "message" && i.role !== "thought" && !!i.text.trim();

export function transcriptOf(items: readonly ThreadItem[], maxMessages: number, perMessage: number): string {
  const spoken = items.filter(isSpoken).slice(-maxMessages);
  return spoken.map((m) => `${m.role === "user" ? "User" : "Agent"}: ${clip(m.text.trim(), perMessage)}`).join("\n\n");
}

export function lastAgentText(items: readonly ThreadItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it && it.kind === "message" && it.role === "agent" && it.text.trim()) return it.text.trim();
  }
  return "";
}

export function lastUserText(items: readonly ThreadItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it && it.kind === "message" && it.role === "user") return it.text.trim();
  }
  return "";
}

export function firstUserText(items: readonly ThreadItem[]): string {
  const first = items.find((i) => i.kind === "message" && i.role === "user");
  return first && first.kind === "message" ? first.text.trim() : "";
}

export function changedPaths(items: readonly ThreadItem[]): string[] {
  let from = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it && it.kind === "message" && it.role === "user") { from = i; break; }
  }
  const seen = new Set<string>();
  for (const it of items.slice(from)) {
    if (it.kind !== "tool" || it.status === "failed") continue;
    for (const c of it.content) if (c.type === "diff" && c.path) seen.add(c.path);
  }
  return [...seen];
}

export function matchOption(option: ConfigOption, wanted: string): string | undefined {
  const w = wanted.trim().toLowerCase();
  if (!w) return undefined;
  const exact = option.options.find((o) => o.value.toLowerCase() === w || o.name.toLowerCase() === w);
  if (exact) return exact.value;
  return option.options.find((o) => o.value.toLowerCase().includes(w) || o.name.toLowerCase().includes(w))?.value;
}

export function rolePreface(role: Role, mainAgent: string, items: readonly ThreadItem[]): string {
  const parts = [`You are working as "${role.name}" for another coding agent (${mainAgent}) in the same folder.`];
  if (role.instructions?.trim()) parts.push(role.instructions.trim());
  const talk = transcriptOf(items, 6, 1500);
  if (talk) parts.push(`The recent conversation between the user and ${mainAgent}, for context:\n\n${talk}`);
  parts.push("Your task:");
  return clip(parts.join("\n\n"), PREFACE_MAX);
}

export const HANDOFF_MAX = 24_000;

export function handoffTranscript(items: readonly ThreadItem[], max = HANDOFF_MAX): string {
  const spoken = items.filter(isSpoken).slice(-24);
  const lastAgent = spoken.map((m) => m.role).lastIndexOf("agent");
  const lines = spoken.map((m, i) => `${m.role === "user" ? "User" : "Agent"}: ${clip(m.text.trim(), m.role === "user" ? 2000 : i === lastAgent ? 6000 : 1200)}`);
  const out: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (size + line.length > max) { out.unshift("…"); break; }
    out.unshift(line);
    size += line.length + 2;
  }
  return out.join("\n\n");
}

export function handoffPreface(fromAgent: string, items: readonly ThreadItem[], movedFrom?: string): string {
  const kept = handoffTranscript(items);
  if (!kept) return "";
  return [
    movedFrom
      ? `You are taking over this conversation from another coding agent (${fromAgent}). It worked in the folder ${movedFrom}. The user has moved the conversation to the folder you are in now, so paths in the conversation refer to the old folder.`
      : `You are taking over this conversation from another coding agent (${fromAgent}). It worked in this same folder, so its file changes are already here.`,
    `The conversation so far:\n\n${kept}`,
    "Continue from there. The user's next message:",
  ].join("\n\n");
}

export function reviewTask(paths: readonly string[], spec?: string): string {
  const list = paths.slice(0, 40).map((p) => `- ${p}`).join("\n");
  const more = paths.length > 40 ? `\n- and ${paths.length - 40} more` : "";
  return [
    "Review the changes the main agent just made in this folder. Do not change any file.",
    `Changed files:\n${list}${more}`,
    ...(spec ? [`The plan this work follows. Also report any acceptance criterion it does not meet:\n\n${spec.length > 6000 ? spec.slice(0, 6000) + " …" : spec}`] : []),
    "Review only the diff of these files: run git diff on them, and read a new file whole. Report only problems that affect correctness, security or data loss. Skip style, naming, formatting and suggestions.",
    "Write one finding per line, starting with its level in brackets, then the file and what is wrong. For example:\n[high] src/auth.ts: the token is never checked for expiry\nUse [high] for a bug, crash, security hole or data loss in normal use, [medium] for a case that can really happen, [low] for an unlikely edge case.",
    'When there is nothing to report, answer exactly "No issues found."',
  ].join("\n\n");
}

export function reviewIsClean(text: string): boolean {
  return !text.trim() || /^\W*(no issues|lgtm|looks good)\b/i.test(text.trim());
}

export type Finding = { level: "high" | "medium" | "low"; text: string };

const LEVEL =
  /^\s*(?:[-*+]|\d+[.)])?\s*(?:\*\*|__)?(?:\[(high|medium|low)\]|\((high|medium|low)\)|(high|medium|low)(?=\s*(?::|\s[-\u2013\u2014]\s|\*\*|__)))(?:\*\*|__)?\s*(?::|[-\u2013\u2014](?=\s))?\s*(?:\*\*|__)?\s*/i;
const NEW_ITEM = /^\s*(?:[-*+]|\d+[.)]|#{1,6})\s/;

export function reviewFindings(text: string): Finding[] {
  const out: Finding[] = [];
  let current: Finding | undefined;
  for (const line of text.split(/\r?\n/)) {
    const m = LEVEL.exec(line);
    if (m) {
      const level = (m[1] ?? m[2] ?? m[3] ?? "").toLowerCase() as Finding["level"];
      current = { level, text: line.slice(m[0].length).trim() };
      out.push(current);
    } else if (current && /^\s+\S/.test(line) && !NEW_ITEM.test(line)) {
      current.text += `\n${line.trim()}`;
    } else {
      current = undefined;
    }
  }
  return out;
}

export function forwardedFindings(text: string): string {
  if (reviewIsClean(text)) return "";
  const found = reviewFindings(text);
  if (!found.length) return text.trim();
  return found
    .filter((f) => f.level !== "low")
    .map((f) => `- [${f.level}] ${f.text}`)
    .join("\n");
}

export function feedbackPrompt(roleName: string, agent: string, text: string): string {
  const findings = forwardedFindings(text);
  if (!findings) return "";
  return `Review from ${roleName} (${agent}):\n\n${clip(findings, 20_000)}\n\nFix what is valid. Say briefly what you left as it is and why.`;
}

export { clip };
