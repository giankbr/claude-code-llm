import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import type { SessionMeta } from "./api";
import { StoreProvider, useStore } from "./store";
import { Thread } from "./Thread";
import { Composer } from "./Composer";
import { Launch } from "./Launch";
import { Icon, Mark, useOutside } from "./ui";
import { AgentIcon } from "./agentIcons";
import { SettingsModal } from "./Settings";
import { DetailsPanel } from "./DetailsPanel";
import type { PanelTab } from "./DetailsPanel";
import { TerminalDrawer } from "./TerminalDrawer";
import { SearchOverlay } from "./Search";
import "./styles.css";

function rel(ts?: number) {
  if (!ts) return "";
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return Math.floor(s) + "s";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return Math.floor(s / 86400) + "d";
}
function folderName(m: SessionMeta) {
  const p = m.git?.worktree || m.cwd || "";
  if (!p) return "";
  if (/^\/(Users|home)\/[^/]+\/?$/.test(p) || p === "/root") return "Home";
  return p.replace(/\/+$/, "").split("/").pop() || p;
}
function title(m: SessionMeta) { return m.name || m.title || "New thread"; }

function AgentMark({ agent }: { agent?: string }) { return <AgentIcon agent={agent} />; }

function ThreadRow({ m }: { m: SessionMeta }) {
  const s = useStore();
  const [menu, setMenu] = useState(false);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(title(m));
  const ref = useOutside(() => setMenu(false));
  const commit = () => { const n = name.trim(); if (n && n !== title(m)) api.rename(m.id, n).then(() => s.reload()); setEditing(false); };

  if (editing) return (
    <div className="trow sel">
      <span className="mark"><AgentMark agent={m.agent} /></span>
      <input className="nm" autoFocus value={name} onChange={(e) => setName(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") { setName(title(m)); setEditing(false); } }}
        style={{ border: 0, background: "transparent", color: "var(--fg)", font: "inherit", minWidth: 0 }} />
    </div>
  );
  return (
    <div className={"trow" + (s.activeTab?.sessionId === m.id ? " sel" : "")} onClick={() => s.openSession(m.id)}>
      <span className="mark">{m.pinned ? <Icon.pin className="pinmark" /> : <AgentMark agent={m.agent} />}</span>
      <span className="nm">{title(m)}</span>
      <span className="meta rowmeta">{folderName(m)} {rel(m.ts)}</span>
      <span className="rowmenu" ref={ref as React.RefObject<HTMLSpanElement>}>
        <button className="rowbtn" onClick={(e) => { e.stopPropagation(); setMenu((v) => !v); }}><Icon.dots /></button>
        {menu && (
          <div className="menu" style={{ top: "calc(100% - 4px)", right: 0, minWidth: 160 }} onClick={(e) => e.stopPropagation()}>
            <button onClick={() => { api.flag(m.id, { pinned: !m.pinned }).then(() => s.reload()); setMenu(false); }}><Icon.pin /> {m.pinned ? "Unpin" : "Pin"}</button>
            <button onClick={() => { api.flag(m.id, { archived: true }).then(() => s.reload()); setMenu(false); }}><Icon.archive /> Archive</button>
            <button onClick={() => { setEditing(true); setMenu(false); }}><Icon.edit /> Rename</button>
            <div className="sep" />
            <button onClick={() => { s.removeSession(m.id); setMenu(false); }} style={{ color: "var(--destructive)" }}><Icon.trash /> Delete</button>
          </div>
        )}
      </span>
    </div>
  );
}

function Sidebar() {
  const s = useStore();
  const [tab, setTab] = useState<"projects" | "chats">("chats");
  const [q, setQ] = useState("");
  const [showArchived, setShowArchived] = useState(false);

  const all = s.sessions.filter((m) => m.transport === "acp" && !m.attachedTo);
  const archived = all.filter((m) => m.archived);
  const live = all.filter((m) => !m.archived);
  const filtered = q ? live.filter((m) => title(m).toLowerCase().includes(q.toLowerCase())) : live;
  const sorted = [...filtered].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  const pinned = sorted.filter((m) => m.pinned);
  const rest = sorted.filter((m) => !m.pinned);

  const groups = useMemo(() => {
    const out: [string, SessionMeta[]][] = [];
    if (pinned.length) out.push(["Pinned", pinned]);
    if (tab === "projects") {
      const by = new Map<string, SessionMeta[]>();
      for (const m of rest) { const k = folderName(m) || "No folder"; (by.get(k) ?? by.set(k, []).get(k)!).push(m); }
      out.push(...by.entries());
    } else out.push(["Today", rest]);
    return out;
  }, [sorted.map((m) => m.id + (m.pinned ? "1" : "0")).join(), tab]);

  return (
    <aside className="side">
      <div className="seg">
        <button className={tab === "projects" ? "on" : ""} onClick={() => setTab("projects")}><Icon.folder /> Projects</button>
        <button className={tab === "chats" ? "on" : ""} onClick={() => setTab("chats")}><Icon.chat /> Chats</button>
      </div>
      <div className="side-head"><span>{tab === "projects" ? "Projects" : "Chats"}</span><button onClick={s.newTab}><Icon.plus /></button></div>
      {tab === "chats" && (
        <div className="side-search"><Icon.search /><input placeholder="Filter chats…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      )}
      <div className="side-list">
        {groups.map(([g, list]) => (
          <div key={g}>
            <div className="side-group">{g}</div>
            {list.map((m) => <ThreadRow key={m.id} m={m} />)}
          </div>
        ))}
        {sorted.length === 0 && <div className="notice" style={{ padding: "6px 10px" }}>No threads yet.</div>}
        {archived.length > 0 && (
          <div>
            <button className="side-group" style={{ display: "flex", alignItems: "center", gap: 6, border: 0, background: "transparent", cursor: "pointer", width: "100%" }} onClick={() => setShowArchived((v) => !v)}>
              <Icon.chevron className={showArchived ? "" : "flip"} style={{ width: 12, height: 12 }} /> Archived ({archived.length})
            </button>
            {showArchived && archived.map((m) => <ThreadRow key={m.id} m={m} />)}
          </div>
        )}
      </div>
      <div className="side-foot">Maestro</div>
    </aside>
  );
}

function homeTilde(p?: string) { return p ? p.replace(/^\/(Users|home)\/[^/]+/, "~") : "~"; }

// Far-left icon rail: the logo, the main destinations, then tools at the bottom.
function Rail(p: { sideOn: boolean; onSide: () => void; hasSession: boolean; panel: PanelTab | null; onPanel: (t: PanelTab) => void; onSearch: () => void; termOn: boolean; onTerm: () => void; onSettings: () => void }) {
  const s = useStore();
  const light = s.settings?.theme === "light";
  return (
    <nav className="rail">
      <div className="rail-logo"><Mark size={22} /></div>
      <button className={"railbtn" + (p.sideOn ? " on" : "")} title="Threads" onClick={p.onSide}><Icon.chat /></button>
      <button className={"railbtn" + (p.panel === "changes" ? " on" : "")} title="Changes" disabled={!p.hasSession} onClick={() => p.onPanel("changes")}><Icon.branch /></button>
      <button className="railbtn" title="New thread" onClick={s.newTab}><Icon.edit /></button>
      <button className={"railbtn" + (p.panel === "history" ? " on" : "")} title="History" disabled={!p.hasSession} onClick={() => p.onPanel("history")}><Icon.history /></button>
      <button className="railbtn" title="Search  ⌘K" onClick={p.onSearch}><Icon.search /></button>
      <div className="grow" />
      <button className={"railbtn" + (p.termOn ? " on" : "")} title="Terminal" disabled={!p.hasSession} onClick={p.onTerm}><Icon.terminal /></button>
      <button className="railbtn" title="Settings" onClick={p.onSettings}><Icon.sliders /></button>
      <button className="railbtn" title={light ? "Dark theme" : "Light theme"} onClick={() => s.saveSettings({ theme: light ? "dark" : "light" })}><Icon.palette /></button>
    </nav>
  );
}

function TitleBar({ onToggleSide, onTogglePanel, panelOn, canPanel }: { onToggleSide: () => void; onTogglePanel: () => void; panelOn: boolean; canPanel: boolean }) {
  return (
    <header className="titlebar" data-tauri-drag-region>
      <button className="iconbtn" onClick={onToggleSide} title="Toggle sidebar"><Icon.side /></button>
      <span className="tt" data-tauri-drag-region>Maestro</span>
      <button className={"iconbtn" + (panelOn ? " on" : "")} title="Details panel" disabled={!canPanel} onClick={onTogglePanel}><Icon.panel /></button>
    </header>
  );
}

function TabBar({ onToggleTerm, termOn }: { onToggleTerm: () => void; termOn: boolean }) {
  const s = useStore();
  return (
    <div className="tabbar">
      <div className="tabs">
        {s.tabs.map((t) => {
          const m = t.sessionId ? s.sessions.find((x) => x.id === t.sessionId) : undefined;
          const dot = m?.agentState === "blocked" ? "blocked" : m?.agentState === "working" || m?.activeTurn ? "working" : m && m.status !== "exited" ? "idle" : "";
          return (
            <button key={t.key} className={"tab" + (t.key === s.activeKey ? " sel" : "")} onClick={() => s.setActive(t.key)}>
              <AgentMark agent={m?.agent} />
              <span className="nm">{m ? title(m) : "New thread"}</span>
              {dot && <span className={"dot " + dot} />}
              <span className="x" onClick={(e) => { e.stopPropagation(); s.closeTab(t.key); }}><Icon.x /></span>
            </button>
          );
        })}
      </div>
      <div className="tabtools">
        <button className={"iconbtn" + (termOn ? " on" : "")} title="Terminal" onClick={onToggleTerm}><Icon.terminal /></button>
        <button className="iconbtn" onClick={s.newTab} title="New thread"><Icon.plus /></button>
      </div>
    </div>
  );
}

function StatusBar({ meta, onTerm, onSettings, onBranch }: { meta: SessionMeta | undefined; onTerm: () => void; onSettings: () => void; onBranch: () => void }) {
  const s = useStore();
  const vscode = s.openApps.find((a) => a.id === "vscode") || s.openApps[0];
  const [branch, setBranch] = useState<string | undefined>(undefined);
  const id = meta?.id;
  useEffect(() => {
    setBranch(undefined);
    if (!id) return;
    let dead = false;
    const tick = () => api.gitStatus(id).then((g) => { if (!dead) setBranch(g.isRepo ? g.branch ?? "detached" : undefined); }).catch(() => {});
    tick();
    const t = window.setInterval(tick, 6000);
    return () => { dead = true; window.clearInterval(t); };
  }, [id]);
  return (
    <div className="statbar">
      <span className="sb static"><Icon.server /> {meta ? folderName(meta) : "Home"}</span>
      {branch && <button className="sb" onClick={onBranch} title="Branch and changes"><Icon.branch /> {branch} <Icon.chevron className="chev" /></button>}
      {meta && <span className="sb static path"><Icon.folder /> {homeTilde(meta.git?.worktree || meta.cwd)}</span>}
      <div className="sp" />
      {meta && vscode && <button className="sb" onClick={() => api.open(meta.id, vscode.id)}><Icon.ext /> Open in {vscode.name}</button>}
      <button className="sb" onClick={onTerm} title="Terminal" disabled={!meta}><Icon.monitor /></button>
      <button className="sb" onClick={onSettings} title="Notifications"><Icon.bell /></button>
      <button className="sb" onClick={onSettings} title="Settings"><Icon.gear /></button>
    </div>
  );
}

function Main() {
  const s = useStore();
  const [mini, setMini] = useState(false);
  const [panel, setPanel] = useState<PanelTab | null>(null);
  const [term, setTerm] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [search, setSearch] = useState(false);
  const tab = s.activeTab;

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setSearch((v) => !v); }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);
  const meta = tab?.sessionId ? s.sessions.find((x) => x.id === tab.sessionId) : undefined;
  const data = tab?.sessionId ? s.thread(tab.sessionId) : undefined;
  const hasSession = !!tab?.sessionId;
  const showPanel = panel !== null && hasSession;
  const cols = `52px ${mini ? "0px" : "248px"} minmax(0,1fr)` + (showPanel ? " 400px" : "");
  // The rail and status bar open the panel on a given tab; the same button closes it again.
  const openPanel = (t: PanelTab) => setPanel((cur) => (cur === t ? null : t));
  const toggleTerm = () => hasSession && setTerm((v) => !v);

  return (
    <div className="app" style={{ gridTemplateColumns: cols }}>
      <TitleBar onToggleSide={() => setMini((v) => !v)} onTogglePanel={() => setPanel((cur) => (cur ? null : "changes"))} panelOn={showPanel} canPanel={hasSession} />
      <Rail sideOn={!mini} onSide={() => setMini((v) => !v)} hasSession={hasSession} panel={showPanel ? panel : null} onPanel={openPanel}
        onSearch={() => setSearch(true)} termOn={term && hasSession} onTerm={toggleTerm} onSettings={() => setSettingsOpen(true)} />
      {mini ? <span /> : <Sidebar />}
      <main>
        <TabBar onToggleTerm={toggleTerm} termOn={term && hasSession} />
        {tab && !tab.sessionId ? (
          <Launch
            agents={s.agents}
            defaultAgent={s.settings?.defaultAgent}
            onSend={(text, agent, cwd, worktree) => s.send(tab, { agent, cwd, text, worktree })}
          />
        ) : tab ? (
          <>
            <Thread sessionId={tab.sessionId!} data={data} meta={meta} />
            {term && tab.sessionId && <TerminalDrawer key={tab.sessionId} threadId={tab.sessionId} onClose={() => setTerm(false)} />}
            <Composer
              mode="thread"
              state={data?.state}
              sessionId={tab.sessionId}
              folderLabel={meta ? folderName(meta) || "Home folder" : undefined}
              onSend={(text, files) => s.send(tab, { agent: meta?.agent || "", text, files })}
              onStop={() => tab.sessionId && api.cancel(tab.sessionId)}
            />
          </>
        ) : null}
        <StatusBar meta={meta} onTerm={toggleTerm} onSettings={() => setSettingsOpen(true)} onBranch={() => setPanel("changes")} />
      </main>
      {showPanel && tab?.sessionId && <DetailsPanel id={tab.sessionId} busy={data?.state.activeTurn ?? false} onClose={() => setPanel(null)} tab={panel!} onTab={setPanel} />}
      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
      {search && <SearchOverlay onClose={() => setSearch(false)} />}
      {s.toastMsg && <div className="toast">{s.toastMsg}</div>}
    </div>
  );
}

export default function App() {
  return (
    <StoreProvider>
      <Main />
    </StoreProvider>
  );
}
