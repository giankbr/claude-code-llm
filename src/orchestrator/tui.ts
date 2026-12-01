import path from "node:path";
import blessed from "blessed";
import { ensureDaemon, OrchestratorClient } from "./client.ts";
import { age, sanitizeForDisplay, shortPath } from "./render.ts";
import type { SessionMeta } from "./protocol.ts";

const MAX_LOG = 200 * 1024;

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
    if (s.parentId && byId.has(s.parentId)) {
      const arr = kids.get(s.parentId) ?? [];
      arr.push(s);
      kids.set(s.parentId, arr);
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
      lines.push(`{gray-fg}${g}{/}`);
      lastGroup = g;
    }
    const selected = i === selIdx;
    const bar = selected ? "{blue-fg}▎{/}" : " ";
    const indent = "  ".repeat(depth);
    const nm = s.name ?? s.agent;
    const nameStyle = selected ? `{blue-fg}{bold}${nm}{/}` : `{bold}${nm}{/}`;
    const branch = s.git ? " {blue-fg}⎇{/}" : "";
    if (selected) selLine = lines.length;
    lines.push(`${bar} ${indent}${dot(s)} ${nameStyle}${branch}  {gray-fg}${age(s.createdAt)}{/}`);
    lines.push(`${bar}   ${indent}{gray-fg}${stateWord(s)} · ${s.agent}{/}`);
    i++;
  }
  return { lines, selLine };
}

export async function runTui(): Promise<void> {
  await ensureDaemon();
  const control = await OrchestratorClient.connect();

  const screen = blessed.screen({ smartCSR: true, title: "maestro", fullUnicode: true });

  const sidebar = blessed.box({
    top: 0,
    left: 0,
    width: "32%",
    bottom: 3,
    label: " agents ",
    tags: true,
    scrollable: true,
    border: { type: "line" },
    style: { border: { fg: "gray" } },
  });

  const logBox = blessed.box({
    top: 0,
    left: "32%",
    right: 0,
    bottom: 3,
    label: " output ",
    tags: false,
    scrollable: true,
    alwaysScroll: true,
    scrollbar: { ch: " ", style: { bg: "blue" } },
    border: { type: "line" },
    style: { border: { fg: "gray" } },
  });

  const input = blessed.textbox({
    bottom: 0,
    left: 0,
    right: 0,
    height: 3,
    label: " send ▸  (↑↓/jk select · Tab focus · Enter send · x kill · q quit · `maestro attach <id>` for full-screen) ",
    inputOnFocus: true,
    border: { type: "line" },
    style: { border: { fg: "gray" } },
  });

  screen.append(sidebar);
  screen.append(logBox);
  screen.append(input);

  let items: Item[] = [];
  let selIdx = 0;
  let currentId: string | null = null;
  let followClient: OrchestratorClient | null = null;
  let logBuf = "";

  const setLog = (text: string) => {
    logBuf = text.length > MAX_LOG ? text.slice(text.length - MAX_LOG) : text;
    logBox.setContent(sanitizeForDisplay(logBuf));
    logBox.setScrollPerc(100);
    screen.render();
  };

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

  const switchFollow = async (id: string) => {
    if (id === currentId) return;
    currentId = id;
    if (followClient) followClient.close();
    logBuf = "";
    logBox.setContent("");
    const m = items.find((it) => it.s.id === id)?.s;
    const sub = m ? ` · ${m.git ? m.git.branch + " · " : ""}${shortPath(m.cwd)}` : "";
    logBox.setLabel(` output · ${id}${sub} `);
    screen.render();
    try {
      followClient = await OrchestratorClient.connect();
      const snapshot = await followClient.follow({ sessionId: id }, (e) => {
        if (e.sessionId !== currentId) return;
        if (e.event === "data") setLog(logBuf + e.chunk);
        else if (e.event === "exit") setLog(logBuf + `\n[exited ${e.exitCode}]\n`);
      });
      setLog(snapshot);
    } catch (err) {
      setLog(`(could not attach: ${err instanceof Error ? err.message : err})`);
    }
  };

  const selectedId = (): string | null => items[selIdx]?.s.id ?? null;

  const move = (delta: number) => {
    if (items.length === 0) return;
    selIdx = Math.min(items.length - 1, Math.max(0, selIdx + delta));
    renderSidebar();
    const id = selectedId();
    if (id) void switchFollow(id);
  };

  const refresh = async () => {
    try {
      const list = await control.request<SessionMeta[]>({ type: "list" });
      items = forest(list);
      if (selIdx >= items.length) selIdx = Math.max(0, items.length - 1);
      renderSidebar();
      const id = selectedId();
      if (id && id !== currentId) void switchFollow(id);
    } catch {
      // daemon may have gone away
    }
  };

  const quit = () => {
    if (followClient) followClient.close();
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
}
