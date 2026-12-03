// Watching a thread's pull request: when a check fails or someone comments,
// the thread's agent is told so it can fix it. This file holds the pure part,
// what is new since the last look and what the agent is told.
import type { PrInfo } from "../gitlog.ts";

/** What the watch has seen already: failed checks by name, and the time of the newest comment. */
export type PrSeen = { failed: string[]; since: number };

export type PrNews = { failed: PrInfo["checks"]; feedback: PrInfo["feedback"] };

/** What is new on the pull request, and what the watch has seen after this look. */
export function prNews(pr: PrInfo, seen: PrSeen): { news: PrNews | null; seen: PrSeen } {
  const failedNow = pr.checks.filter((c) => c.status === "fail");
  // A check that passes again is forgotten, so failing a second time is news again.
  const failed = failedNow.filter((c) => !seen.failed.includes(c.name));
  const feedback = pr.feedback.filter((f) => f.ts > seen.since);
  const next: PrSeen = { failed: failedNow.map((c) => c.name), since: Math.max(seen.since, ...pr.feedback.map((f) => f.ts)) };
  return { news: failed.length || feedback.length ? { failed, feedback } : null, seen: next };
}

/** The first look sees what is there already: only what comes after it is news. */
export const firstSeen = (pr: PrInfo, now: number): PrSeen => ({ failed: pr.checks.filter((c) => c.status === "fail").map((c) => c.name), since: Math.max(now, ...pr.feedback.map((f) => f.ts)) });

/** What the agent is told. */
export function prNewsPrompt(pr: Pick<PrInfo, "number" | "url">, news: PrNews): string {
  const parts = [`Pull request #${pr.number} (${pr.url}) needs attention.`];
  if (news.failed.length) parts.push("Failed checks:\n" + news.failed.map((c) => `- ${c.name}${c.url ? ` (${c.url})` : ""}`).join("\n"));
  if (news.feedback.length) {
    parts.push("New comments and reviews:\n" + news.feedback.map((f) => `- ${f.author}${f.state ? ` (${f.state})` : ""}: ${f.body || "(no text)"}`).join("\n"));
  }
  parts.push("Look into it and fix what is valid. Commit and push the fix to the same branch. Say briefly what you changed and what you left as it is.");
  return parts.join("\n\n");
}
