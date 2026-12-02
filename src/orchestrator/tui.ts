import path from "node:path";
import blessed from "blessed";
import { ensureDaemon, OrchestratorClient } from "./client.ts";
import { age, screenToDisplay, shortPath } from "./render.ts";
import type { SessionMeta } from "./protocol.ts";

type Item = { s: SessionMeta; depth: number };

/** Herdr-style status dot: filled for active states, hollow for idle. */
function dot(s: SessionMeta): string {
  if (s.status === "exited") return s.exitCode ? "{red-fg}✗{/}" : "{gray-fg}·{/}";
  switch (s.agentState) {
    case "blocked":
      return "{red-fg}●{/}";
    case "working":
      return "{cyan-fg}●{/}";
    case "done":
      return "{green-fg}●{/}";
    case "idle":
      return "{gray-fg}○{/}";
    default:
      return "{cyan-fg}●{/}";
  }
}

function stateWord(s: SessionMeta): string {
  if (s.status === "exited") return s.exitCode ? `exited ${s.exitCode}` : "done";
  return s.agentState ?? "running";
}

/** Parent→child forest order (lineage). */
function forest(list: SessionMeta[]): Item[] {
  const byId = new Map(list.map((s) => [s.id, s]));
  const kids = new Map<string, SessionMeta[]>();
  const roots: SessionMeta[] = [];
  for (const s of list) {
    // A helper terminal is listed under its thread, like a child.
    const above = s.attachedTo ?? s.parentId;
    if (above && byId.has(above)) {
      const arr = kids.get(above) ?? [];
      arr.push(s);
      kids.set(above, arr);
    } else roots.push(s);
  }
  const out: Item[] = [];
  const walk = (s: SessionMeta, d: number) => {
    out.push({ s, depth: d });
    for (const c of kids.get(s.id) ?? []) walk(c, d + 1);
  };
  for (const r of roots) walk(r, 0);
  return out;
}

function groupKey(s: SessionMeta): string {
  return path.basename(s.git?.repo ?? s.cwd);
}

/**
 * Build the Herdr-style sidebar: sessions grouped by repo, each a two-line entry
 * (dot + name, then "state · agent"), with the selected row marked. Pure so it
 * can be tested without a TTY. Returns blessed-tag lines + the selected line idx.
 */
export function buildSidebarLines(items: Item[], selIdx: number): { lines: string[]; selLine: number } {
  const lines: string[] = [];
  let selLine = 0;
  let i = 0;
  let lastGroup = "";
  for (const { s, depth } of items) {
    const g = groupKey(s);
    if (g !== lastGroup) {
      if (lastGroup) lines.push("");
      lines.push(`{#71717a-fg}{bold}${g}{/}`);
      lastGroup = g;
    }
    const selected = i === selIdx;
    const bar = selected ? "{#4f8cff-fg}▎{/}" : " ";
    const indent = "  ".repeat(depth);
    const nm = s.name ?? s.agent;
    const nameStyle = selected ? `{#4f8cff-fg}{bold}${nm}{/}` : `{bold}${nm}{/}`;
    const branch = s.git ? " {#4f8cff-fg}⎇{/}" : "";
    if (selected) selLine = lines.length;
    lines.push(`${bar} ${indent}${dot(s)} ${nameStyle}${branch}  {#71717a-fg}${age(s.createdAt)}{/}`);
    lines.push(`${bar}   ${indent}{#71717a-fg}${stateWord(s)} · ${s.agent}{/}`);
    i++;
  }
  return { lines, selLine };
}

export async function runTui(): Promise<void> {
  await ensureDaemon();
  const control = await OrchestratorClient.connect();

  const screen = blessed.screen({ smartCSR: true, title: "maestro", fullUnicode: true });

  // T3 Code language on the terminal: black base, hairline grey borders, one
  // electric-blue accent on the focused pane and selected row.
  const LINE = "#303036"; // hairline, ≈ white/8% on black
  const ACCENT = "#4f8cff";
  const paneStyle = {
    bg: "black" as const,
    border: { fg: LINE },
    label: { fg: "#a1a1aa" },
    focus: { border: { fg: ACCENT } },
  };

  const sidebar = blessed.box({
    top: 0,
    left: 0,
    width: "34%",
    bottom: 3,
    label: " AGENTS ",
    tags: true,
    scrollable: true,
    padding: { left: 1, right: 1 },
    border: { type: "line" },
    style: paneStyle,
  });

  const logBox = blessed.box({
    top: 0,
    left: "34%",
    right: 0,
    bottom: 3,
    label: " OUTPUT ",
    tags: false,
    scrollable: true,
    alwaysScroll: true,
    padding: { left: 1, right: 1 },
    scrollbar: { ch: " ", style: { bg: ACCENT } },
    border: { type: "line" },
    style: paneStyle,
  });

  const input = blessed.textbox({
    bottom: 0,
    left: 0,
    right: 0,
    height: 3,
    label: " SEND  ·  ↑↓/jk select · Tab focus · Enter send · x kill · q quit ",
    inputOnFocus: true,
    padding: { left: 1, right: 1 },
    border: { type: "line" },
    style: paneStyle,
  });

  screen.append(sidebar);
  screen.append(logBox);
  screen.append(input);

  let items: Item[] = [];
  let selIdx = 0;
  let currentId: string | null = null;

  const renderSidebar = () => {
    if (items.length === 0) {
      sidebar.setContent("{gray-fg}no sessions{/}\n{gray-fg}maestro run claude{/}");
      screen.render();
      return;
    }
    const { lines, selLine } = buildSidebarLines(items, selIdx);
    sidebar.setContent(lines.join("\n"));
    sidebar.scrollTo(Math.max(0, selLine - 2));
    screen.render();
  };

  const selectedId = (): string | null => items[selIdx]?.s.id ?? null;

  // Poll the emulator-rendered screen of the selected session (faithful preview).
  const renderScreen = async () => {
    const id = currentId;
    if (!id) {
      logBox.setContent("");
      logBox.setLabel(" output ");
      screen.render();
      return;
    }
    const m = items.find((it) => it.s.id === id)?.s;
    const sub = m ? ` · ${m.git ? m.git.branch + " · " : ""}${shortPath(m.cwd)}` : "";
    logBox.setLabel(` output · ${id}${sub} `);
    try {
      const raw = await control.request<string>({ type: "screen", sessionId: id });
      logBox.setContent(screenToDisplay(raw));
      logBox.setScrollPerc(100);
    } catch {
      // session may be gone
    }
    screen.render();
  };

  const select = (id: string | null) => {
    if (id === currentId) return;
    currentId = id;
    logBox.setContent("");
    void renderScreen();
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
      items = forest(list);
      if (selIdx >= items.length) selIdx = Math.max(0, items.length - 1);
      renderSidebar();
      const id = selectedId();
      if (id && id !== currentId) select(id);
    } catch {
      // daemon may have gone away
    }
  };

  const quit = () => {
    control.close();
    screen.destroy();
    process.exit(0);
  };

  screen.key(["q", "C-c"], quit);
  screen.key(["up", "k"], () => {
    if (screen.focused !== input) move(-1);
  });
  screen.key(["down", "j"], () => {
    if (screen.focused !== input) move(1);
  });
  screen.key(["tab"], () => {
    if (screen.focused === input) sidebar.focus();
    else input.focus();
    screen.render();
  });
  screen.key(["x"], () => {
    if (screen.focused === input) return;
    const id = selectedId();
    if (id) control.request({ type: "kill", sessionId: id }).then(refresh);
  });
  screen.key(["i", "enter"], () => {
    if (screen.focused !== input) input.focus();
  });

  input.on("submit", (value: string) => {
    const id = currentId;
    if (id && value) control.request({ type: "send", sessionId: id, data: value, enter: true });
    input.clearValue();
    input.focus();
    screen.render();
  });

  sidebar.focus();
  await refresh();
  setInterval(refresh, 1000);
  setInterval(renderScreen, 400); // faithful live preview of the selected session
}
