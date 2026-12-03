const PLAN_MARK = "[Plan first]";
const BUILD_MARK = "[Build from plan]";
const SEP = "\n\n" + PLAN_MARK + " ";

export function isPlanAsk(text: string): boolean {
  return text.includes(SEP) || text.startsWith(PLAN_MARK + " ");
}

export function stripPlanAsk(text: string): string {
  if (text.startsWith(PLAN_MARK + " ")) return "";
  const at = text.lastIndexOf(SEP);
  return at < 0 ? text : text.slice(0, at).trimEnd();
}

export function planOfBuild(text: string): string | undefined {
  if (!text.startsWith(BUILD_MARK)) return undefined;
  const m = /<plan>\n([\s\S]*)\n<\/plan>\s*$/.exec(text);
  return m ? m[1] : undefined;
}
