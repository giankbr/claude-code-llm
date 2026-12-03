import type { PrInfo } from "../gitlog.ts";

export type PrSeen = { failed: string[]; since: number };

export type PrNews = { failed: PrInfo["checks"]; feedback: PrInfo["feedback"] };

export function prNews(pr: PrInfo, seen: PrSeen): { news: PrNews | null; seen: PrSeen } {
  const failedNow = pr.checks.filter((c) => c.status === "fail");
  const failed = failedNow.filter((c) => !seen.failed.includes(c.name));
  const feedback = pr.feedback.filter((f) => f.ts > seen.since);
  const next: PrSeen = { failed: failedNow.map((c) => c.name), since: Math.max(seen.since, ...pr.feedback.map((f) => f.ts)) };
  return { news: failed.length || feedback.length ? { failed, feedback } : null, seen: next };
}

export const firstSeen = (pr: PrInfo, now: number): PrSeen => ({ failed: pr.checks.filter((c) => c.status === "fail").map((c) => c.name), since: Math.max(now, ...pr.feedback.map((f) => f.ts)) });

export function prNewsPrompt(pr: Pick<PrInfo, "number" | "url">, news: PrNews): string {
  const parts = [`Pull request #${pr.number} (${pr.url}) needs attention.`];
  if (news.failed.length) parts.push("Failed checks:\n" + news.failed.map((c) => `- ${c.name}${c.url ? ` (${c.url})` : ""}`).join("\n"));
  if (news.feedback.length) {
    parts.push("New comments and reviews:\n" + news.feedback.map((f) => `- ${f.author}${f.state ? ` (${f.state})` : ""}: ${f.body || "(no text)"}`).join("\n"));
  }
  parts.push("Look into it and fix what is valid. Commit and push the fix to the same branch. Say briefly what you changed and what you left as it is.");
  return parts.join("\n\n");
}
