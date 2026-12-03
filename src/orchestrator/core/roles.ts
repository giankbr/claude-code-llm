// Roles: named jobs ("Reviewer" on codex, "Coder" on claude) that agents do for
// a thread. This file holds the pure parts: which role a message goes to, and
// the text a role or a new agent is handed so it knows the conversation.
import type { ConfigOption, Role, ThreadItem } from "../protocol.ts";

export const PREFACE_MAX = 60_000;
export const RESULT_MAX = 6000;

const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max).trimEnd() + " …" : text);

/** `@id rest` at the start of a message: the role and what is left of the message. */
export function mentionedRole(text: string, roles: readonly Role[]): { role: Role; rest: string } | undefined {
  const m = /^\s*@([a-z0-9][a-z0-9_-]*)\s+([\s\S]+)$/i.exec(text);
  if (!m) return undefined;
  const id = (m[1] ?? "").toLowerCase();
  const role = roles.find((r) => r.id === id);
  const rest = (m[2] ?? "").trim();
  return role && rest ? { role, rest } : undefined;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The words of a role's `when`, lowercased. */
export function whenWords(when: string | undefined): string[] {
  return (when ?? "").split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
}

/**
 * The role whose `when` words appear most often in the message (whole words,
 * any case). No role when none appears; the earlier role wins a tie.
 */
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

/** The last messages of a thread as plain text, oldest first. */
export function transcriptOf(items: readonly ThreadItem[], maxMessages: number, perMessage: number): string {
  const spoken = items.filter(isSpoken).slice(-maxMessages);
  return spoken.map((m) => `${m.role === "user" ? "User" : "Agent"}: ${clip(m.text.trim(), perMessage)}`).join("\n\n");
}

/** The last thing the agent said, or "". */
export function lastAgentText(items: readonly ThreadItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it && it.kind === "message" && it.role === "agent" && it.text.trim()) return it.text.trim();
  }
  return "";
}

/** The first thing the user said, or "". */
export function firstUserText(items: readonly ThreadItem[]): string {
  const first = items.find((i) => i.kind === "message" && i.role === "user");
  return first && first.kind === "message" ? first.text.trim() : "";
}

/** Files the tools of the latest turn changed (from their diffs), in order, without repeats. */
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

/** The value of `option` that `wanted` names: an exact value or name first, then a part of one. */
export function matchOption(option: ConfigOption, wanted: string): string | undefined {
  const w = wanted.trim().toLowerCase();
  if (!w) return undefined;
  const exact = option.options.find((o) => o.value.toLowerCase() === w || o.name.toLowerCase() === w);
  if (exact) return exact.value;
  return option.options.find((o) => o.value.toLowerCase().includes(w) || o.name.toLowerCase().includes(w))?.value;
}

/** What a role is told before its task: its instructions and the recent conversation of the thread it works for. */
export function rolePreface(role: Role, mainAgent: string, items: readonly ThreadItem[]): string {
  const parts = [`You are working as "${role.name}" for another coding agent (${mainAgent}) in the same folder.`];
  if (role.instructions?.trim()) parts.push(role.instructions.trim());
  const talk = transcriptOf(items, 6, 1500);
  if (talk) parts.push(`The recent conversation between the user and ${mainAgent}, for context:\n\n${talk}`);
  parts.push("Your task:");
  return clip(parts.join("\n\n"), PREFACE_MAX);
}

/** What the agent taking over a thread is told with the user's next message. */
export function handoffPreface(fromAgent: string, items: readonly ThreadItem[], movedFrom?: string): string {
  const talk = transcriptOf(items, 30, 4000);
  if (!talk) return "";
  // Keep the end of a long conversation: that is where the work stands.
  const kept = talk.length > PREFACE_MAX - 600 ? "… " + talk.slice(-(PREFACE_MAX - 600)) : talk;
  return [
    movedFrom
      ? `You are taking over this conversation from another coding agent (${fromAgent}). It worked in the folder ${movedFrom}. The user has moved the conversation to the folder you are in now, so paths in the conversation refer to the old folder.`
      : `You are taking over this conversation from another coding agent (${fromAgent}). It worked in this same folder, so its file changes are already here.`,
    `The conversation so far:\n\n${kept}`,
    "Continue from there. The user's next message:",
  ].join("\n\n");
}

/** The task a review role gets after a turn that changed files. */
export function reviewTask(paths: readonly string[]): string {
  const list = paths.slice(0, 40).map((p) => `- ${p}`).join("\n");
  return [
    "Review the changes the main agent just made in this folder. Do not change any file.",
    `Changed files:\n${list}`,
    'Look at the actual diff (for example with git diff). Report real problems only: bugs, broken behaviour, missed cases. Answer with a short list, each item naming the file and what is wrong; answer exactly "No issues" when there is nothing to fix.',
  ].join("\n\n");
}

/** True when a review found nothing to send back. */
export function reviewIsClean(text: string): boolean {
  return !text.trim() || /^\W*(no issues|lgtm|looks good)\b/i.test(text.trim());
}

/** How a role's answer is given to the thread's agent. */
export function feedbackPrompt(roleName: string, agent: string, text: string): string {
  return `Review from ${roleName} (${agent}):\n\n${clip(text.trim(), 20_000)}\n\nFix what is valid. Say briefly what you left as it is and why.`;
}

export { clip };
