import os from "node:os";
import pc from "picocolors";
import type { AgentState, SessionMeta, SessionStatus } from "./protocol.ts";

/**
 * Output styling for `maestro`, inspired by Herdr (framed terminal panes, bold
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

/** Leading spark: self-reported agent state wins over raw process status. */
export function rowGlyph(s: SessionMeta): string {
  if (s.status === "exited") return s.exitCode ? pc.red("✗") : pc.green("✓");
  if (s.status === "starting") return pc.yellow("◐");
  switch (s.agentState) {
    case "blocked":
      return pc.red("⚑");
    case "working":
      return pc.cyan("◆");
    case "done":
      return pc.green("✓");
    case "idle":
      return pc.dim("○");
    default:
      return pc.cyan("●");
  }
}

const STATE_WORD: Record<AgentState, string> = {
  working: "working",
  blocked: "blocked",
  done: "done",
  idle: "idle",
};

/** Colored, fixed-width state tag ("blocked", "working", …) or blank padding. */
export function stateTag(s: SessionMeta, width: number): { text: string; raw: string } {
  if (s.status === "exited" || !s.agentState) {
    return { text: " ".repeat(width), raw: " ".repeat(width) };
  }
  const word = STATE_WORD[s.agentState];
  const color =
    s.agentState === "blocked"
      ? pc.red
      : s.agentState === "working"
        ? pc.cyan
        : s.agentState === "done"
          ? pc.green
          : pc.dim;
  const raw = word.padEnd(width);
  return { text: color(raw), raw };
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

/**
 * Clean raw PTY output for a non-emulating display pane: keep SGR colour, drop
 * everything a real terminal would *act on* rather than print (cursor moves,
 * mode sets, OSC title/cwd, charset selects, bracketed paste, bare control
 * bytes). Without this, those escapes leak as literal junk like `[K`, `]2;…`.
 */
/* eslint-disable no-control-regex */
const OSC_ANY = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g; // OSC title/cwd/icon, BEL- or ST-terminated
// Full CSI grammar: params (0x30-0x3F) + intermediates (0x20-0x2F) + final (0x40-0x7E).
// Covers [?2026$p, [>4;2m, [?25l, [2K, … Kept only when it is a pure SGR colour (`[…m`).
const CSI_ANY = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const PURE_SGR = /^\x1b\[[0-9;]*m$/;
const CHARSET_ESC = /\x1b[()][0-9A-Za-z]/g; // G0/G1 charset selects
const LONE_ESC = /\x1b[^[\]]/g; // 2-byte escapes (save/restore cursor, keypad…), never CSI/OSC
const BARE_CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g; // control bytes except \t \n ESC
/* eslint-enable no-control-regex */

export function sanitizeForDisplay(s: string): string {
  return s
    .replace(OSC_ANY, "")
    .replace(CSI_ANY, (m) => (PURE_SGR.test(m) ? m : ""))
    .replace(CHARSET_ESC, "")
    .replace(LONE_ESC, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(BARE_CTRL, "");
}

// eslint-disable-next-line no-control-regex
const CURSOR_FWD = /\x1b\[(\d*)C/g;

/**
 * Turn a terminal emulator's serialized screen (SerializeAddon output) into
 * display text: cursor-forward gaps become real spaces, colour is kept. The
 * emulator has already resolved cursor positioning, so this renders faithfully.
 */
export function screenToDisplay(serialized: string): string {
  const spaced = serialized.replace(CURSOR_FWD, (_m, n: string) =>
    " ".repeat(Math.min(400, parseInt(n || "1", 10)))
  );
  return sanitizeForDisplay(spaced).replace(/\n{3,}/g, "\n\n").replace(/[ \t]+\n/g, "\n");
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

/** One session row, optionally indented as a child: ●  t1  claude  "name"  2m  ~/path */
export function sessionRow(s: SessionMeta, depth = 0): { line: string; rawLen: number } {
  const treeRaw = depth > 0 ? "  ".repeat(depth - 1) + "└ " : "";
  const tree = depth > 0 ? pc.dim("  ".repeat(depth - 1) + "└ ") : "";
  const glyph = rowGlyph(s);
  const id = cell(s.id, 4, accent);
  const agent = cell(s.agent, 9, (t) => pc.bold(t));
  const name = s.name ? pc.italic(pc.dim(`"${s.name}"`)) : pc.dim("—");
  const nameRaw = s.name ? `"${s.name}"` : "—";
  const namePad = " ".repeat(Math.max(0, 16 - nameRaw.length));
  const state = stateTag(s, 8);
  const a = cell(age(s.createdAt), 4, pc.dim);
  const where = pc.dim(shortPath(s.cwd));

  const line = `${tree}${glyph}  ${id} ${agent} ${name}${namePad} ${state.text} ${a} ${where}`;
  const rawLen =
    treeRaw.length +
    1 + 2 + 4 + 1 + 9 + 1 + nameRaw.length + namePad.length + 1 + state.raw.length + 1 + 4 + 1 +
    shortPath(s.cwd).length;
  return { line, rawLen };
}

/** Order sessions as a parent→child forest (T3 lineage). */
function forest(sessions: SessionMeta[]): Array<{ s: SessionMeta; depth: number }> {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const children = new Map<string, SessionMeta[]>();
  const roots: SessionMeta[] = [];
  for (const s of sessions) {
    // A helper terminal is listed under its thread, like a child.
    const above = s.attachedTo ?? s.parentId;
    if (above && byId.has(above)) {
      (children.get(above) ?? children.set(above, []).get(above)!).push(s);
    } else {
      roots.push(s);
    }
  }
  const out: Array<{ s: SessionMeta; depth: number }> = [];
  const walk = (s: SessionMeta, depth: number) => {
    out.push({ s, depth });
    for (const c of children.get(s.id) ?? []) walk(c, depth + 1);
  };
  for (const r of roots) walk(r, 0);
  return out;
}

/** Render the full `maestro ls` panel. */
export function renderSessionList(sessions: SessionMeta[]): string {
  const running = sessions.filter((s) => s.status === "running").length;
  const title = `maestro · ${sessions.length} agents · ${running} running`;

  const rows = forest(sessions).map(({ s, depth }) => sessionRow(s, depth));
  const width = Math.max(title.length + 4, ...rows.map((r) => r.rawLen), 46);

  const out: string[] = [panelTop(title, width)];
  if (rows.length === 0) {
    const empty = pc.dim("no sessions — spawn one with " + pc.reset(accent("maestro run claude")));
    out.push(panelLine(empty, "no sessions — spawn one with maestro run claude".length, width));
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
    (s.git ? "\n" + pc.dim("  branch ") + accent(s.git.branch) + pc.dim(` ← ${s.git.base}`) : "") +
    "\n" +
    pc.dim("  follow: ") +
    accent(`maestro logs ${s.id} --follow`)
  );
}
