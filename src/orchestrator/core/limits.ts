// Plan limits of a Claude account, as Claude Code's own `/usage` reports them.
// The agent answers `/usage` locally (no model call, no tokens); this file
// reads the limits out of that answer.
import type { PlanLimit } from "../protocol.ts";

const unescape = (s: string): string => s.replace(/\\([\\`*_[\]<>|])/g, "$1").trim();

const LABELS: Record<string, string> = { "5-hour limit": "Current session", "Weekly · all models": "Current week (all models)" };

/** The limit lines of a `/usage` answer: `**label** — **66%** · Resets …`. */
export function parseLimits(markdown: string): { plan?: string; limits: PlanLimit[] } {
  const limits: PlanLimit[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const m = /^\*\*(.+?)\*\*\s+—\s+\*\*(\d+(?:\.\d+)?)%\*\*(?:\s+·\s+Resets\s+(.+))?$/.exec(line.trim());
    if (!m) continue;
    const raw = unescape(m[1] ?? "");
    const weekly = /^Weekly · (.+)$/.exec(raw);
    const label = LABELS[raw] ?? (weekly ? `Current week (${weekly[1]})` : raw);
    const limit: PlanLimit = { label, used: Math.min(100, Number(m[2])) };
    if (m[3]) limit.resets = unescape(m[3]);
    limits.push(limit);
  }
  const plan = /^>\s*Claude (.+?) subscription usage\s*$/m.exec(markdown);
  return { ...(plan ? { plan: unescape(plan[1] ?? "") } : {}), limits };
}
