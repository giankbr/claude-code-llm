import type { ThreadItem } from "../protocol.ts";

const LIMIT = /rate.?limit|usage limit|limit reached|hit your (usage )?limit|quota|exceeded ?budget|budget exceeded|insufficient.?(credit|balance|quota|funds)|out of credits|credit balance|too many requests|\b429\b|resource.?exhausted/i;

export function limitHit(items: readonly ThreadItem[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "message" && it.role === "user") return undefined;
    if (it.kind === "message" && it.role === "agent" && it.text.trim()) return undefined;
    if (it.kind === "notice" && it.level === "error" && LIMIT.test(it.text)) return it.text;
  }
  return undefined;
}
