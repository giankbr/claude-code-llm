import path from "node:path";
import blessed from "blessed";
import { ensureDaemon, OrchestratorClient } from "./client.ts";
import { age, screenToDisplay, shortPath } from "./render.ts";
import type { SessionMeta, ThreadItem, ThreadResponse } from "./protocol.ts";

type Item = { s: SessionMeta; depth: number };

const ACCENT = "#5c8bff";
const MUTED = "#71717a";
const DIM = "#52525b";
const LINE = "#2a2a30";

const esc = (t: string) => blessed.escape(t);

function dot(s: SessionMeta): string {
  if (s.status === "exited") return s.exitCode ? "{red-fg}✗{/}" : `{${DIM}-fg}·{/}`;
  switch (s.agentState) {
    case "blocked":
      return "{yellow-fg}●{/}";
    case "working":
      return `{${ACCENT}-fg}●{/}`;
    case "done":
      return "{green-fg}●{/}";
    case "idle":
      return `{${MUTED}-fg}○{/}`;
    default:
      return `{${ACCENT}-fg}●{/}`;
  }
}

function stateWord(s: SessionMeta): string {
  if (s.status === "exited") return s.exitCode ? `exited ${s.exitCode}` : "done";
  if (s.agentState === "blocked") return "needs you";
  return s.agentState ?? "running";
}

const nameOf = (s: SessionMeta) => s.name ?? s.title ?? s.agent;

function forest(list: SessionMeta[]): Item[] {
  const shown = list.filter((s) => !s.archived);
  const byId = new Map(shown.map((s) => [s.id, s]));
  const kids = new Map<string, SessionMeta[]>();
  const roots: SessionMeta[] = [];
  for (const s of shown) {
    const above = s.attachedTo ?? s.parentId;
    if (above && byId.has(above)) {
      const arr = kids.get(above) ?? [];
      arr.push(s);
      kids.set(above, arr);
    } else roots.push(s);
  }
  roots.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.createdAt - a.createdAt);
  const out: Item[] = [];
  const walk = (s: SessionMeta, d: number) => {
    out.push({ s, depth: d });
    for (const c of kids.get(s.id) ?? []) walk(c, d + 1);
  };
  for (const r of roots) walk(r, 0);
  return out;
}

function groupKey(s: SessionMeta): string {
  return path.basename(s.git?.repo ?? s.cwd) || "~";
}

export function buildSidebarLines(items: Item[], selIdx: number, width = 40): { lines: string[]; selLine: number } {
  const lines: string[] = [];
  let selLine = 0;
  let lastGroup = "";
  const room = Math.max(8, width - 14);
  items.forEach(({ s, depth }, i) => {
    const g = groupKey(s);
    if (g !== lastGroup) {
      if (lastGroup) lines.push("");
      lines.push(`{${MUTED}-fg}${esc(g.toUpperCase())}{/}`);
      lastGroup = g;
    }
    const selected = i === selIdx;
    const bar = selected ? `{${ACCENT}-fg}▎{/}` : " ";
    const indent = "  ".repeat(depth);
    let nm = nameOf(s);
    if (nm.length > room - depth * 2) nm = nm.slice(0, Math.max(4, room - depth * 2 - 1)) + "…";
    const nameStyle = selected ? `{white-fg}{bold}${esc(nm)}{/}` : `{#d4d4d8-fg}${esc(nm)}{/}`;
    const pin = s.pinned ? ` {${MUTED}-fg}⌃{/}` : "";
    const branch = s.git ? ` {${ACCENT}-fg}⎇{/}` : "";
    const word = stateWord(s);
    const wordStyle = s.agentState === "blocked" ? `{yellow-fg}${word}{/}` : s.agentState === "working" ? `{${ACCENT}-fg}${word}{/}` : `{${MUTED}-fg}${word}{/}`;
    if (selected) selLine = lines.length;
    lines.push(`${bar} ${indent}${dot(s)} ${nameStyle}${pin}${branch}  {${DIM}-fg}${age(s.createdAt)}{/}`);
    lines.push(`${bar}   ${indent}${wordStyle}{${MUTED}-fg} · ${esc(s.agent)} · ${s.id}{/}`);
  });
  return { lines, selLine };
}

function wrap(text: string, width: number, prefix = ""): string[] {
  const out: string[] = [];
  const w = Math.max(10, width - prefix.length);
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    let line = raw;
    if (!line) { out.push(prefix); continue; }
    while (line.length > w) {
      let cut = line.lastIndexOf(" ", w);
      if (cut < w * 0.5) cut = w;
      out.push(prefix + line.slice(0, cut));
      line = line.slice(cut).replace(/^ /, "");
    }
    out.push(prefix + line);
  }
  return out;
}

function markdown(text: string, width: number): string[] {
  const out: string[] = [];
  let code = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) { code = !code; continue; }
    if (code) { out.push(...wrap(line, width, "  ").map((l) => `{#a1a1aa-fg}${esc(l)}{/}`)); continue; }
    const head = /^#{1,6}\s+(.*)$/.exec(line);
    const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line);
    const src = head ? head[1]! : bullet ? `${bullet[1]}• ${bullet[2]}` : line;
    for (const l of wrap(src, width)) {
      const styled = esc(l).replace(/\*\*([^*]+)\*\*/g, "{bold}$1{/bold}").replace(/`([^`]+)`/g, `{#c4b5fd-fg}$1{/}`);
      out.push(head ? `{bold}{white-fg}${styled}{/}` : styled);
    }
  }
  return out;
}

export function renderThread(items: ThreadItem[], width: number): string {
  const out: string[] = [];
  const gap = () => { if (out.length && out[out.length - 1] !== "") out.push(""); };
  for (const it of items) {
    if (it.kind === "message") {
      if (it.role === "user") {
        gap();
        out.push(...wrap(it.text, width, "› ").map((l, i) => (i === 0 ? `{${ACCENT}-fg}{bold}›{/} {white-fg}${esc(l.slice(2))}{/}` : `  {white-fg}${esc(l.slice(2))}{/}`)));
        gap();
      } else if (it.role === "thought") {
        const n = it.text.trim().split("\n").filter(Boolean).length;
        out.push(`{${DIM}-fg}✻ Thought${n > 1 ? ` · ${n} lines` : ""}{/}`);
      } else {
        out.push(...markdown(it.text.trim(), width));
      }
    } else if (it.kind === "tool") {
      const mark = it.status === "failed" ? "{red-fg}✗{/}" : it.status === "completed" ? `{${MUTED}-fg}⏺{/}` : `{${ACCENT}-fg}◌{/}`;
      let title = it.title.replace(/\s+/g, " ").trim();
      if (title.length > width - 6) title = title.slice(0, width - 7) + "…";
      out.push(`${mark} {${MUTED}-fg}${esc(title)}{/}`);
    } else if (it.kind === "plan") {
      for (const e of it.entries) out.push(`  {${MUTED}-fg}${e.status === "completed" ? "✓" : e.status === "in_progress" ? "▸" : "○"} ${esc(e.content)}{/}`);
    } else if (it.kind === "permission") {
      if (it.resolved) out.push(`{${MUTED}-fg}⛨ ${esc(it.title.replace(/\s+/g, " ").slice(0, width - 16))} · ${it.resolved === "cancelled" ? "cancelled" : "answered"}{/}`);
      else {
        gap();
        out.push(`{yellow-fg}{bold}⛨ The agent asks{/}`);
        out.push(...wrap(it.title, width, "  ").map((l) => `{#d4d4d8-fg}${esc(l)}{/}`));
        out.push("  " + it.options.map((o, i) => `{yellow-fg}${i + 1}{/} ${esc(o.name)}`).join("   "));
      }
    } else if (it.kind === "notice") {
      out.push(...wrap(it.text, width, "· ").map((l) => (it.level === "error" ? `{red-fg}${esc(l)}{/}` : `{${MUTED}-fg}${esc(l)}{/}`)));
    }
  }
  return out.join("\n");
}

export async function runTui(): Promise<void> {
  await ensureDaemon();
  const control = await OrchestratorClient.connect();

  const screen = blessed.screen({ smartCSR: true, title: "podyum", fullUnicode: true });
  const pane = { border: { fg: LINE }, label: { fg: MUTED }, focus: { border: { fg: ACCENT } } };

  const header = blessed.box({ top: 0, left: 0, right: 0, height: 1, tags: true, style: { bg: "#18181b" } });
  const sidebar = blessed.box({
    top: 1, left: 0, width: "32%", bottom: 4, label: " Threads ", tags: true, scrollable: true,
    padding: { left: 1, right: 1 }, border: { type: "line" }, style: pane,
  });
  const logBox = blessed.box({
    top: 1, left: "32%", right: 0, bottom: 4, label: " ", tags: true, scrollable: true, alwaysScroll: true,
    padding: { left: 1, right: 1 }, scrollbar: { ch: " ", style: { bg: "#3f3f46" } }, border: { type: "line" }, style: pane,
  });
  const input = blessed.textbox({
    bottom: 1, left: 0, right: 0, height: 3, label: " Message ", inputOnFocus: true,
    padding: { left: 1, right: 1 }, border: { type: "line" }, style: pane,
  });
  const footer = blessed.box({ bottom: 0, left: 0, right: 0, height: 1, tags: true, style: { bg: "#18181b" } });
  for (const el of [header, sidebar, logBox, input, footer]) screen.append(el);

  let items: Item[] = [];
  let selIdx = 0;
  let currentId: string | null = null;
  let pending: { requestId: string; options: { optionId: string; name: string }[] } | null = null;
  let killArmed: string | null = null;
  let flash = "";
  let flashTimer: NodeJS.Timeout | undefined;

  const say = (text: string) => {
    flash = text;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { flash = ""; renderChrome(); }, 3500);
    renderChrome();
  };

  const current = () => items.find((it) => it.s.id === currentId)?.s;
  const key = (k: string, what: string) => `{${ACCENT}-fg}${k}{/} {${MUTED}-fg}${what}{/}`;

  const renderChrome = () => {
    const all = items.map((i) => i.s);
    const working = all.filter((s) => s.agentState === "working" || s.activeTurn).length;
    const blocked = all.filter((s) => s.agentState === "blocked").length;
    header.setContent(` {bold}{${ACCENT}-fg}▲ podyum{/}  {${MUTED}-fg}${all.length} threads{/}` +
      (working ? `  {${ACCENT}-fg}● ${working} working{/}` : "") +
      (blocked ? `  {yellow-fg}● ${blocked} need${blocked === 1 ? "s" : ""} you{/}` : ""));
    const typing = screen.focused === input;
    const hints = typing
      ? [key("enter", "send"), key("esc", "back to the list")]
      : [key("↑↓", "select"), key("enter", "write"), ...(pending ? [key("1-" + pending.options.length, "answer")] : []), key("c", "stop turn"), key("x", "end"), key("q", "quit")];
    footer.setContent(" " + (flash ? `{yellow-fg}${esc(flash)}{/}` : hints.join("   ")));
    screen.render();
  };

  const renderSidebar = () => {
    if (items.length === 0) {
      sidebar.setContent(`{${MUTED}-fg}No threads yet.{/}\n\n{${MUTED}-fg}Start one with{/}\n{${ACCENT}-fg}podyum run claude{/}`);
    } else {
      const { lines, selLine } = buildSidebarLines(items, selIdx, Number(sidebar.width) - 4);
      sidebar.setContent(lines.join("\n"));
      sidebar.scrollTo(Math.max(0, selLine - 2));
    }
    renderChrome();
  };

  const selectedId = (): string | null => items[selIdx]?.s.id ?? null;

  const renderMain = async () => {
    const id = currentId;
    const m = current();
    if (!id || !m) {
      logBox.setContent(`{${MUTED}-fg}Pick a thread on the left.{/}`);
      logBox.setLabel(" ");
      pending = null;
      renderChrome();
      return;
    }
    const sub = `${m.git ? m.git.branch + " · " : ""}${shortPath(m.cwd)}`;
    logBox.setLabel(` ${esc(nameOf(m))} {${MUTED}-fg}· ${esc(m.agent)} · ${esc(sub)}{/} `);
    try {
      if (m.transport === "acp") {
        const t = await control.request<ThreadResponse>({ type: "thread", sessionId: id });
        if (currentId !== id) return;
        const open = [...t.items].reverse().find((i): i is Extract<ThreadItem, { kind: "permission" }> => i.kind === "permission" && !i.resolved);
        pending = open ? { requestId: open.id, options: open.options } : null;
        const atEnd = logBox.getScrollPerc() >= 99 || logBox.getScrollHeight() <= Number(logBox.height);
        const body = renderThread(t.items, Number(logBox.width) - 5);
        const busy = t.state.activeTurn ? `\n\n{${ACCENT}-fg}◌ ${esc(m.agent)} is working…{/}` : "";
        logBox.setContent(body ? body + busy : `{${MUTED}-fg}Nothing here yet. Press enter to write the first message.{/}`);
        if (atEnd) logBox.setScrollPerc(100);
      } else {
        pending = null;
        const raw = await control.request<string>({ type: "screen", sessionId: id });
        logBox.setContent(esc(screenToDisplay(raw)));
        logBox.setScrollPerc(100);
      }
    } catch {
    }
    renderChrome();
  };

  const select = (id: string | null) => {
    if (id === currentId) return;
    currentId = id;
    killArmed = null;
    logBox.setContent("");
    void renderMain();
  };

  const move = (delta: number) => {
    if (items.length === 0) return;
    selIdx = Math.min(items.length - 1, Math.max(0, selIdx + delta));
    renderSidebar();
    select(selectedId());
  };

  const refresh = async () => {
    try {
      const list = await control.request<SessionMeta[]>({ type: "list" });
      const keep = selectedId();
      items = forest(list);
      const at = keep ? items.findIndex((i) => i.s.id === keep) : -1;
      selIdx = at >= 0 ? at : Math.min(selIdx, Math.max(0, items.length - 1));
      renderSidebar();
      const id = selectedId();
      if (id !== currentId) select(id);
    } catch {
    }
  };

  const quit = () => {
    control.close();
    screen.destroy();
    process.exit(0);
  };

  const listKeys = (keys: string[], fn: () => void) => screen.key(keys, () => { if (screen.focused !== input) fn(); });

  screen.key(["C-c"], quit);
  listKeys(["q"], quit);
  listKeys(["up", "k"], () => move(-1));
  listKeys(["down", "j"], () => move(1));
  listKeys(["pageup"], () => { logBox.scroll(-Math.max(1, Number(logBox.height) - 4)); screen.render(); });
  listKeys(["pagedown"], () => { logBox.scroll(Math.max(1, Number(logBox.height) - 4)); screen.render(); });
  listKeys(["enter", "i", "tab"], () => { if (currentId) { input.focus(); renderChrome(); } });
  listKeys(["1", "2", "3", "4"], () => {});
  for (const n of [1, 2, 3, 4]) {
    listKeys([String(n)], () => {
      const id = currentId;
      const opt = pending?.options[n - 1];
      if (!id || !pending || !opt) return;
      control.request({ type: "permission", sessionId: id, requestId: pending.requestId, optionId: opt.optionId })
        .then(() => { say(`Answered: ${opt.name}`); void renderMain(); }, (e) => say(e instanceof Error ? e.message : String(e)));
    });
  }
  listKeys(["c"], () => {
    const m = current();
    if (!m || m.transport !== "acp") return;
    control.request({ type: "cancel", sessionId: m.id }).then(() => say(`Stopped the turn in ${m.id}.`), (e) => say(e instanceof Error ? e.message : String(e)));
  });
  listKeys(["x"], () => {
    const id = selectedId();
    if (!id) return;
    if (killArmed !== id) { killArmed = id; say(`Press x again to end ${id}.`); return; }
    killArmed = null;
    control.request({ type: "kill", sessionId: id }).then(() => { say(`Ended ${id}.`); return refresh(); }, (e) => say(e instanceof Error ? e.message : String(e)));
  });

  input.key(["escape"], () => { input.cancel(); sidebar.focus(); renderChrome(); });
  input.on("submit", (value: string) => {
    const m = current();
    const text = value.trim();
    input.clearValue();
    if (m && text) {
      const req = m.transport === "acp"
        ? control.request({ type: "prompt", sessionId: m.id, text })
        : control.request({ type: "send", sessionId: m.id, data: value, enter: true });
      req.then(() => void renderMain(), (e) => say(e instanceof Error ? e.message : String(e)));
    }
    input.focus();
    renderChrome();
  });
  screen.on("resize", () => { renderSidebar(); void renderMain(); });

  sidebar.focus();
  await refresh();
  setInterval(refresh, 1000);
  setInterval(() => void renderMain(), 500);
}
