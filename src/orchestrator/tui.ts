import blessed from "blessed";
import { ensureDaemon, OrchestratorClient } from "./client.ts";
import { age, sanitizeForDisplay, shortPath } from "./render.ts";
import type { AgentState, SessionMeta } from "./protocol.ts";

const MAX_LOG = 200 * 1024;

const STATE_TAG: Record<AgentState, string> = {
  working: "{cyan-fg}working{/}",
  blocked: "{red-fg}blocked{/}",
  done: "{green-fg}done{/}",
  idle: "{gray-fg}idle{/}",
};

function glyphTag(s: SessionMeta): string {
  if (s.status === "exited") return s.exitCode ? "{red-fg}✗{/}" : "{green-fg}✓{/}";
  if (s.status === "starting") return "{yellow-fg}◐{/}";
  switch (s.agentState) {
    case "blocked":
      return "{red-fg}⚑{/}";
    case "working":
      return "{cyan-fg}◆{/}";
    case "idle":
      return "{gray-fg}○{/}";
    default:
      return "{cyan-fg}●{/}";
  }
}

/** One sidebar row (blessed tag markup). */
function sidebarRow(s: SessionMeta, depth: number): string {
  const indent = depth > 0 ? "  ".repeat(depth - 1) + "└ " : "";
  const name = s.name ? `{gray-fg}"${s.name}"{/}` : "";
  const state = s.status !== "exited" && s.agentState ? " " + STATE_TAG[s.agentState] : "";
  const branch = s.git ? ` {blue-fg}⎇{/}` : "";
  return `${indent}${glyphTag(s)} {blue-fg}${s.id}{/} {bold}${s.agent}{/} ${name}${state}${branch} {gray-fg}${age(
    s.createdAt
  )}{/}`;
}

/** Order sessions parent→child, returning rows and a parallel id list. */
function ordered(sessions: SessionMeta[]): Array<{ s: SessionMeta; depth: number }> {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const kids = new Map<string, SessionMeta[]>();
  const roots: SessionMeta[] = [];
  for (const s of sessions) {
    if (s.parentId && byId.has(s.parentId)) {
      const arr = kids.get(s.parentId) ?? [];
      arr.push(s);
      kids.set(s.parentId, arr);
    } else roots.push(s);
  }
  const out: Array<{ s: SessionMeta; depth: number }> = [];
  const walk = (s: SessionMeta, d: number) => {
    out.push({ s, depth: d });
    for (const c of kids.get(s.id) ?? []) walk(c, d + 1);
  };
  for (const r of roots) walk(r, 0);
  return out;
}

export async function runTui(): Promise<void> {
  await ensureDaemon();
  const control = await OrchestratorClient.connect();

  const screen = blessed.screen({ smartCSR: true, title: "maestro", fullUnicode: true });

  const sidebar = blessed.list({
    top: 0,
    left: 0,
    width: "34%",
    bottom: 3,
    label: " maestro ",
    tags: true,
    keys: true,
    vi: true,
    border: { type: "line" },
    style: {
      border: { fg: "gray" },
      selected: { bg: "blue", fg: "white" },
    },
  });

  const logBox = blessed.box({
    top: 0,
    left: "34%",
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
    label: " send ▸ (Tab list · Enter send · k kill · q quit) ",
    inputOnFocus: true,
    border: { type: "line" },
    style: { border: { fg: "gray" } },
  });

  screen.append(sidebar);
  screen.append(logBox);
  screen.append(input);

  let sessions: Array<{ s: SessionMeta; depth: number }> = [];
  let currentId: string | null = null;
  let followClient: OrchestratorClient | null = null;
  let logBuf = "";

  const setLog = (text: string) => {
    // logBuf holds raw PTY bytes; render a sanitized view (keeps colour, drops
    // cursor/mode/OSC escapes a non-emulating pane can't act on).
    logBuf = text.length > MAX_LOG ? text.slice(text.length - MAX_LOG) : text;
    logBox.setContent(sanitizeForDisplay(logBuf));
    logBox.setScrollPerc(100);
    screen.render();
  };

  const switchFollow = async (id: string) => {
    if (id === currentId) return;
    currentId = id;
    if (followClient) followClient.close();
    logBuf = "";
    logBox.setContent("");
    logBox.setLabel(` output · ${id} `);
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

  const refresh = async () => {
    try {
      const list = await control.request<SessionMeta[]>({ type: "list" });
      sessions = ordered(list);
      const items = sessions.map(({ s, depth }) => sidebarRow(s, depth));
      sidebar.setItems(items.length ? items : ["{gray-fg}no sessions{/}"]);
      // Keep a valid selection and follow it.
      const idx = Math.min((sidebar as unknown as { selected: number }).selected ?? 0, Math.max(0, sessions.length - 1));
      (sidebar as unknown as { select: (i: number) => void }).select(idx);
      const sel = sessions[idx]?.s;
      if (sel && sel.id !== currentId) void switchFollow(sel.id);
      screen.render();
    } catch {
      // daemon may have gone away
    }
  };

  const selectedId = (): string | null => {
    const idx = (sidebar as unknown as { selected: number }).selected ?? 0;
    return sessions[idx]?.s.id ?? null;
  };

  // Follow the highlighted row as the user moves through the list.
  sidebar.on("keypress", () => {
    setImmediate(() => {
      const id = selectedId();
      if (id) void switchFollow(id);
    });
  });

  input.on("submit", (value: string) => {
    const id = currentId;
    if (id && value) control.request({ type: "send", sessionId: id, data: value, enter: true });
    input.clearValue();
    input.focus();
    screen.render();
  });

  const quit = () => {
    if (followClient) followClient.close();
    control.close();
    screen.destroy();
    process.exit(0);
  };

  screen.key(["q", "C-c"], quit);
  screen.key(["tab"], () => {
    if (screen.focused === input) sidebar.focus();
    else input.focus();
    screen.render();
  });
  sidebar.key(["k"], () => {
    const id = selectedId();
    if (id) control.request({ type: "kill", sessionId: id }).then(refresh);
  });
  sidebar.key(["enter", "i"], () => input.focus());

  sidebar.focus();
  await refresh();
  setInterval(refresh, 1000);
}
