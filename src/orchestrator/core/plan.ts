import type { ThreadItem } from "../protocol.ts";

export const PLAN_MARK = "[Plan first]";
export const BUILD_MARK = "[Build from plan]";
export const ASK_MAX = 4000;
export const PLAN_MAX = 60_000;

export const PLAN_NOTE = `${PLAN_MARK} Do not edit, create or delete files, and do not run commands that change anything. Explore the code as needed, then reply with a plan in markdown with these sections: Goal, Approach, Files to change, Acceptance criteria (a checklist of concrete, testable statements), Risks. Keep it short and specific. The user will revise it or build it in a fresh thread.`;

const SEP = "\n\n" + PLAN_MARK + " ";

export function planAsk(text: string): string {
  return isPlanAsk(text) ? text : `${text.trimEnd()}\n\n${PLAN_NOTE}`;
}

export function isPlanAsk(text: string): boolean {
  return text.includes(SEP) || text.startsWith(PLAN_MARK + " ");
}

export function stripPlanAsk(text: string): string {
  if (text.startsWith(PLAN_MARK + " ")) return "";
  const at = text.lastIndexOf(SEP);
  return at < 0 ? text : text.slice(0, at).trimEnd();
}

const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max).trimEnd() + " …" : text);

export function buildPrompt(plan: string, ask?: string): string {
  const parts = [
    BUILD_MARK,
    "Build this plan. Done means every acceptance criterion holds; run the project's checks (tests, type check, lint) and fix what fails.",
  ];
  if (ask?.trim()) parts.push(`The user's original request:\n<request>\n${clip(ask.trim(), ASK_MAX)}\n</request>`);
  parts.push(`<plan>\n${clip(plan.trim(), PLAN_MAX)}\n</plan>`);
  return parts.join("\n\n");
}

export function planOfBuild(text: string): string | undefined {
  if (!text.startsWith(BUILD_MARK)) return undefined;
  const m = /<plan>\n([\s\S]*)\n<\/plan>\s*$/.exec(text);
  return m ? m[1] : undefined;
}

export function specOf(items: readonly ThreadItem[]): string | undefined {
  const first = items.find((it) => it.kind === "message" && it.role === "user");
  return first && first.kind === "message" ? planOfBuild(first.text) : undefined;
}

export function planAt(items: readonly ThreadItem[], itemId: string): { plan: string; ask?: string } {
  const at = items.findIndex((it) => it.id === itemId);
  const item = items[at];
  if (!item || item.kind !== "message" || item.role !== "agent") throw new Error("That message is not an agent reply in this thread");
  if (item.streaming) throw new Error("Wait for the plan to finish first");
  const plan = item.text.trim();
  if (!plan) throw new Error("That reply is empty");
  const asks: string[] = [];
  for (let i = at - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind !== "message" || it.role !== "user") continue;
    if (!isPlanAsk(it.text)) {
      if (!asks.length) asks.push(it.text.trim());
      break;
    }
    asks.unshift(stripPlanAsk(it.text));
  }
  const ask = asks.filter(Boolean).join("\n\n");
  return ask ? { plan, ask } : { plan };
}
