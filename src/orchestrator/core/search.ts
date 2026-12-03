import type { SearchMatch, ThreadItem } from "../protocol.ts";

export const SEARCH_MIN = 2;
export const SEARCH_MAX = 200;
export const SEARCH_LIMIT = 50;
export const SEARCH_PER_THREAD = 3;
export const SNIPPET_CHARS = 160;

export function normaliseQuery(query: unknown): string | null {
  if (typeof query !== "string") return null;
  const q = query.trim();
  if (q.length < SEARCH_MIN || q.length > SEARCH_MAX) return null;
  return q.toLowerCase();
}

export function snippet(text: string, needle: string): string | null {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  const want = needle.replace(/\s+/g, " ");
  const at = lower.indexOf(want);
  if (at === -1) return null;
  const room = Math.max(0, SNIPPET_CHARS - want.length);
  let start = Math.max(0, Math.min(at - Math.floor(room / 3), flat.length - SNIPPET_CHARS));
  let end = Math.min(flat.length, start + SNIPPET_CHARS);
  if (start > 0) {
    const space = flat.indexOf(" ", start);
    if (space !== -1 && space < at && space - start < 20) start = space + 1;
  }
  if (end < flat.length) {
    const space = flat.lastIndexOf(" ", end);
    if (space > at + want.length && end - space < 20) end = space;
  }
  return (start > 0 ? "…" : "") + flat.slice(start, end) + (end < flat.length ? "…" : "");
}

export function searchItems(sessionId: string, items: readonly ThreadItem[], needle: string, max = SEARCH_PER_THREAD): SearchMatch[] {
  const out: SearchMatch[] = [];
  for (let i = items.length - 1; i >= 0 && out.length < max; i--) {
    const item = items[i]!;
    if (item.kind !== "message" || item.role === "thought") continue;
    const text = snippet(item.text, needle);
    if (text !== null) out.push({ id: sessionId, itemId: item.id, role: item.role, snippet: text });
  }
  return out;
}

export type SearchableThread = { id: string; createdAt: number; items: readonly ThreadItem[] };

export async function searchThreads(threads: readonly SearchableThread[], query: unknown): Promise<SearchMatch[]> {
  const needle = normaliseQuery(query);
  if (needle === null) return [];
  const ordered = [...threads].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id, undefined, { numeric: true }));
  const out: SearchMatch[] = [];
  for (const t of ordered) {
    if (out.length >= SEARCH_LIMIT) break;
    out.push(...searchItems(t.id, t.items, needle, Math.min(SEARCH_PER_THREAD, SEARCH_LIMIT - out.length)));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return out;
}
