import os from "node:os";
import pc from "picocolors";
import type { SessionMeta, SessionStatus } from "./protocol.ts";

/**
 * Output styling for `sg`, inspired by Herdr (framed terminal panes, bold
 * numbers) and T3 Code (black base, one electric-blue accent, colored status
 * sparks, right-aligned elapsed timers).
 */

export const accent = (s: string) => pc.blue(s);

/** Colored status spark, T3-style. */
export function statusGlyph(status: SessionStatus, exitCode?: number): string {
  if (status === "running") return pc.cyan("●");
  if (status === "starting") return pc.yellow("◐");
  if (status === "exited") return exitCode ? pc.red("✗") : pc.green("✓");
  return pc.dim("·");
}

export function statusLabel(status: SessionStatus, exitCode?: number): string {
  if (status === "running") return pc.cyan("running");
  if (status === "starting") return pc.yellow("starting");
  if (status === "exited") {
    return exitCode ? pc.red(`exited ${exitCode}`) : pc.dim("done");
  }
  return pc.dim(status);
}

/** Compact age like "3s", "7m", "2h", "4d". */
export function age(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/** Replace $HOME with ~ and keep the tail readable. */
export function shortPath(p: string): string {
  const home = os.homedir();
  const rel = p.startsWith(home) ? "~" + p.slice(home.length) : p;
  if (rel.length <= 34) return rel;
  return "…" + rel.slice(rel.length - 33);
}

/** Pad the visible text, then colorize — avoids ANSI breaking column widths. */
function cell(text: string, width: number, color: (s: string) => string): string {
  const padded = text.length >= width ? text : text + " ".repeat(width - text.length);
  return color(padded);
}

/** A framed, titled panel (Herdr-style pane). `width` is the inner content width. */
export function panelTop(title: string, width: number): string {
  const label = ` ${title} `;
  const dash = Math.max(0, width - label.length - 1);
  return pc.dim("╭─") + accent(pc.bold(label)) + pc.dim("─".repeat(dash) + "╮");
}

export function panelBottom(width: number): string {
  return pc.dim("╰" + "─".repeat(width + 1) + "╯");
}

export function panelLine(content: string, rawLen: number, width: number): string {
  const pad = Math.max(0, width - rawLen);
  return pc.dim("│ ") + content + " ".repeat(pad) + pc.dim(" │");
}

/** One session row: ●  t1   claude  "name"            2m   ~/path */
export function sessionRow(s: SessionMeta): { line: string; rawLen: number } {
  const glyph = statusGlyph(s.status, s.exitCode);
  const id = cell(s.id, 4, accent);
  const agent = cell(s.agent, 9, (t) => pc.bold(t));
  const name = s.name ? pc.italic(pc.dim(`"${s.name}"`)) : pc.dim("—");
  const nameRaw = s.name ? `"${s.name}"` : "—";
  const namePad = " ".repeat(Math.max(0, 16 - nameRaw.length));
  const a = cell(age(s.createdAt), 4, pc.dim);
  const where = pc.dim(shortPath(s.cwd));

  const line = `${glyph}  ${id} ${agent} ${name}${namePad} ${a} ${where}`;
  const rawLen =
    1 + 2 + 4 + 1 + 9 + 1 + nameRaw.length + namePad.length + 1 + 4 + 1 + shortPath(s.cwd).length;
  return { line, rawLen };
}

/** Render the full `sg ls` panel. */
export function renderSessionList(sessions: SessionMeta[]): string {
  const running = sessions.filter((s) => s.status === "running").length;
  const title = `sg · ${sessions.length} agents · ${running} running`;

  const rows = sessions.map(sessionRow);
  const width = Math.max(title.length + 4, ...rows.map((r) => r.rawLen), 46);

  const out: string[] = [panelTop(title, width)];
  if (rows.length === 0) {
    const empty = pc.dim("no sessions — spawn one with " + pc.reset(accent("sg run claude")));
    out.push(panelLine(empty, "no sessions — spawn one with sg run claude".length, width));
  } else {
    for (const r of rows) out.push(panelLine(r.line, r.rawLen, width));
  }
  out.push(panelBottom(width));
  return out.join("\n");
}

/** One-line card shown right after spawning. */
export function spawnedCard(s: SessionMeta): string {
  return (
    accent("▌ ") +
    pc.bold("spawned ") +
    accent(s.id) +
    "  " +
    pc.bold(s.agent) +
    "  " +
    statusLabel(s.status, s.exitCode) +
    "\n" +
    pc.dim(`  pid ${s.pid} · ${shortPath(s.cwd)}`) +
    "\n" +
    pc.dim("  follow: ") +
    accent(`sg logs ${s.id} --follow`)
  );
}
