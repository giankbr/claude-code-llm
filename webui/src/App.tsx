import { agentVisit, hasNativeBrowser, usePanelDriver } from "./NativeBrowser";
import { CompareBar } from "./Compare";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { isRoleTask } from "./api";
import type { SessionMeta } from "./api";
import { StoreProvider, useStore } from "./store";
import { Thread } from "./Thread";
import { Composer } from "./Composer";
import { FolderPicker, Launch } from "./Launch";
import { Icon, Mark, useOutside } from "./ui";
import { AgentIcon } from "./agentIcons";
import { SettingsModal } from "./Settings";
import { DetailsPanel } from "./DetailsPanel";
import { Files } from "./DetailsPanel";
import type { PanelTab } from "./DetailsPanel";
import { TerminalDrawer } from "./TerminalDrawer";
import { Shortcuts } from "./Shortcuts";
import { SearchOverlay, type Command } from "./Search";
import { isPlanAsk, stripPlanAsk } from "./plan";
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

function snoozeTimes(): { label: string; at: number }[] {
  const now = new Date();
  const morning = (d: Date) => { d.setHours(9, 0, 0, 0); return d.getTime(); };
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  const monday = new Date(now); monday.setDate(now.getDate() + ((8 - now.getDay()) % 7 || 7));
  return [
    { label: "For 1 hour", at: now.getTime() + 3600_000 },
    { label: "For 3 hours", at: now.getTime() + 3 * 3600_000 },
    { label: "Until tomorrow, 9:00", at: morning(tomorrow) },
    { label: "Until Monday, 9:00", at: morning(monday) },
  ];
}

const isSnoozed = (m: SessionMeta) => !!m.snoozed && m.snoozed > Date.now() && m.agentState !== "blocked";

function ThreadRow({ m, grouped }: { m: SessionMeta; grouped?: boolean }) {
  const s = useStore();
  const [menu, setMenu] = useState(false);
  const [snoozing, setSnoozing] = useState(false);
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
      <span className="meta rowmeta">{isSnoozed(m) ? `until ${new Date(m.snoozed!).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : grouped ? rel(m.ts) : `${folderName(m)} ${rel(m.ts)}`.trim()}</span>
      <span className="rowmenu" ref={ref as React.RefObject<HTMLSpanElement>}>
        <button className="rowbtn" onClick={(e) => { e.stopPropagation(); setMenu((v) => !v); setSnoozing(false); }}><Icon.dots /></button>
        {menu && (
          <div className="menu" style={{ top: "calc(100% - 4px)", right: 0, minWidth: 160 }} onClick={(e) => e.stopPropagation()}>
            <button onClick={() => { api.flag(m.id, { pinned: !m.pinned }).then(() => s.reload()); setMenu(false); }}><Icon.pin /> {m.pinned ? "Unpin" : "Pin"}</button>
            {isSnoozed(m)
              ? <button onClick={() => { api.flag(m.id, { snoozed: null }).then(() => s.reload()); setMenu(false); }}><Icon.clock /> Wake now</button>
              : <button onClick={() => setSnoozing((v) => !v)}><Icon.clock /> Snooze</button>}
            {snoozing && snoozeTimes().map((t) => <button key={t.label} className="sub" onClick={() => { api.flag(m.id, { snoozed: t.at }).then(() => s.reload()); setMenu(false); }}>{t.label}</button>)}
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

type SideProps = { sessionId?: string; folder?: string; panel: PanelTab | null; onPanel: (t: PanelTab) => void; onSearch: () => void; termOn: boolean; onTerm: () => void; onSettings: () => void; onHide?: () => void };

function Sidebar(p: SideProps) {
  const s = useStore();
  const [tab, setTab] = useState<"threads" | "files">("threads");
  const [byFolder, setByFolder] = useState(false);
  const [q, setQ] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const light = s.settings?.theme === "light";

  const all = s.sessions.filter((m) => m.transport === "acp" && !m.attachedTo && !isRoleTask(m));
  const archived = all.filter((m) => m.archived);
  const live = all.filter((m) => !m.archived && !isSnoozed(m));
  const snoozed = all.filter((m) => !m.archived && isSnoozed(m)).sort((x, y) => x.snoozed! - y.snoozed!);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const filtered = q ? live.filter((m) => title(m).toLowerCase().includes(q.toLowerCase())) : live;
  const sorted = [...filtered].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  const pinned = sorted.filter((m) => m.pinned);
  const rest = sorted.filter((m) => !m.pinned);

  const groups = useMemo(() => {
    const out: [string, SessionMeta[]][] = [];
    if (pinned.length) out.push(["Pinned", pinned]);
    if (byFolder) {
      const by = new Map<string, SessionMeta[]>();
      for (const m of rest) { const k = folderName(m) || "No folder"; (by.get(k) ?? by.set(k, []).get(k)!).push(m); }
      out.push(...by.entries());
    } else out.push(["Recent", rest]);
    return out;
  }, [sorted.map((m) => m.id + (m.pinned ? "1" : "0")).join(), byFolder]);

  return (
    <aside className="side">
      <div className="side-brand">
        <Mark size={20} /> <b>Podyum</b>
        <span className="grow" />
        <button className="iconbtn" title="Search and commands  ⌘K" onClick={p.onSearch}><Icon.search /></button>
        <button className="iconbtn" title="New thread" onClick={s.newTab}><Icon.edit /></button>
        {p.onHide && <button className="iconbtn" title="Hide sidebar" aria-label="Hide sidebar" onClick={p.onHide}><Icon.side /></button>}
      </div>
      <div className="seg">
        <button className={tab === "threads" ? "on" : ""} onClick={() => setTab("threads")}><Icon.chat /> Threads</button>
        <button className={tab === "files" ? "on" : ""} onClick={() => setTab("files")}><Icon.folder /> Files</button>
      </div>
      {tab === "threads" ? (
        <>
          <div className="side-search">
            <Icon.search /><input placeholder="Filter threads…" value={q} onChange={(e) => setQ(e.target.value)} />
            <button className={"side-mini" + (byFolder ? " on" : "")} title={byFolder ? "Grouped by folder" : "Group by folder"} onClick={() => setByFolder((v) => !v)}><Icon.folder /></button>
          </div>
          <div className="side-list">
            {groups.map(([g, list]) => (
              <div key={g}>
                <div className="side-group">{g}</div>
                {list.map((m) => <ThreadRow key={m.id} m={m} grouped={byFolder && g !== "Pinned"} />)}
              </div>
            ))}
            {sorted.length === 0 && <div className="notice" style={{ padding: "6px 10px" }}>No threads yet.</div>}
            {snoozed.length > 0 && (
              <div>
                <button className="side-group" style={{ display: "flex", alignItems: "center", gap: 6, border: 0, background: "transparent", cursor: "pointer", width: "100%" }} onClick={() => setShowSnoozed((v) => !v)}>
                  <Icon.chevron className={showSnoozed ? "" : "flip"} style={{ width: 12, height: 12 }} /> Snoozed ({snoozed.length})
                </button>
                {showSnoozed && snoozed.map((m) => <ThreadRow key={m.id} m={m} />)}
              </div>
            )}
            {archived.length > 0 && (
              <div>
                <button className="side-group" style={{ display: "flex", alignItems: "center", gap: 6, border: 0, background: "transparent", cursor: "pointer", width: "100%" }} onClick={() => setShowArchived((v) => !v)}>
                  <Icon.chevron className={showArchived ? "" : "flip"} style={{ width: 12, height: 12 }} /> Archived ({archived.length})
                </button>
                {showArchived && archived.map((m) => <ThreadRow key={m.id} m={m} />)}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="side-head"><span title={p.folder}>{p.folder ? p.folder.split("/").filter(Boolean).pop() : "Files"}</span></div>
          <div className="side-list files">
            {p.sessionId ? <Files id={p.sessionId} /> : <div className="notice" style={{ padding: "6px 10px" }}>Open a thread to see the files of its folder.</div>}
          </div>
        </>
      )}
      <div className="side-foot">
        <button className={"railbtn" + (p.panel === "changes" ? " on" : "")} title="Changes" disabled={!p.sessionId} onClick={() => p.onPanel("changes")}><Icon.branch /></button>
        <button className={"railbtn" + (p.panel === "history" ? " on" : "")} title="History" disabled={!p.sessionId} onClick={() => p.onPanel("history")}><Icon.history /></button>
        <button className={"railbtn" + (p.termOn ? " on" : "")} title="Terminal" onClick={p.onTerm}><Icon.terminal /></button>
        <span className="grow" />
        <button className="railbtn" title={light ? "Dark theme" : "Light theme"} onClick={() => s.saveSettings({ theme: light ? "dark" : "light" })}><Icon.palette /></button>
        <button className="railbtn" title="Settings" onClick={p.onSettings}><Icon.sliders /></button>
      </div>
    </aside>
  );
}

function TitleBar({ onToggleSide, onTogglePanel, panelOn, canPanel, narrow }: { onToggleSide: () => void; onTogglePanel: () => void; panelOn: boolean; canPanel: boolean; narrow: boolean }) {
  const s = useStore();
  const m = s.activeTab?.sessionId ? s.sessions.find((x) => x.id === s.activeTab!.sessionId) : undefined;
  const name = narrow ? (m ? title(m) : "New thread") : "Podyum";
  return (
    <header className="titlebar" data-tauri-drag-region>
      {narrow ? <button className="iconbtn" onClick={onToggleSide} title="Threads" aria-label="Threads"><Icon.side /></button> : <span />}
      <span className="tt" data-tauri-drag-region>{narrow && m && <AgentMark agent={m.agent} />}<span>{name}</span></span>
      <span className="tbtools">
        {narrow && <button className="iconbtn" onClick={s.newTab} title="New thread" aria-label="New thread"><Icon.plus /></button>}
        <button className={"iconbtn" + (panelOn ? " on" : "")} title="Details panel" aria-label="Details panel" disabled={!canPanel} onClick={onTogglePanel}><Icon.panel /></button>
      </span>
    </header>
  );
}

function TabBar({ onToggleTerm, termOn, onShowSide }: { onToggleTerm: () => void; termOn: boolean; onShowSide?: () => void }) {
  const s = useStore();
  return (
    <div className="tabbar">
      {onShowSide && <button className="iconbtn tabside" title="Show sidebar" aria-label="Show sidebar" onClick={onShowSide}><Icon.side /></button>}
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

function useMedia(q: string) {
  const [on, setOn] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const m = window.matchMedia(q);
    const h = () => setOn(m.matches);
    h();
    m.addEventListener("change", h);
    return () => m.removeEventListener("change", h);
  }, [q]);
  return on;
}

function Main() {
  const s = useStore();
  usePanelDriver();
  const [mini, setMini] = useState(false);
  const [panel, setPanel] = useState<PanelTab | null>(null);
  const [term, setTerm] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsAt, setSettingsAt] = useState<string>();
  const [search, setSearch] = useState(false);
  const [keys, setKeys] = useState(false);
  const tab = s.activeTab;

  const live = useRef(s);
  live.current = s;
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const k = e.key.toLowerCase();
      const st = live.current;
      if (k === "k") { e.preventDefault(); setSearch((v) => !v); }
      else if (k === "/") { e.preventDefault(); setKeys((v) => !v); }
      else if (k === "n") { e.preventDefault(); st.newTab(); }
      else if (k === "w" && st.activeTab && st.tabs.length > 1) { e.preventDefault(); st.closeTab(st.activeTab.key); }
      else if (/^[1-9]$/.test(k)) {
        const t = k === "9" ? st.tabs[st.tabs.length - 1] : st.tabs[Number(k) - 1];
        if (t) { e.preventDefault(); st.setActive(t.key); }
      }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);
  const meta = tab?.sessionId ? s.sessions.find((x) => x.id === tab.sessionId) : undefined;
  const data = tab?.sessionId ? s.thread(tab.sessionId) : undefined;
  const visit = hasNativeBrowser() ? agentVisit(data?.items) : null;
  useEffect(() => {
    if (visit && Date.now() - visit.ts < 30_000) setPanel("browser");
  }, [visit?.id]);
  const hasSession = !!tab?.sessionId;
  const [roleBy, setRoleBy] = useState<Record<string, string>>({});
  const roles = s.settings?.roles ?? [];
  const isTask = !!meta && isRoleTask(meta);
  const picked = tab?.sessionId ? roleBy[tab.sessionId] : undefined;
  const role = isTask || !roles.length ? "main" : picked && (picked === "main" || picked === "auto" || roles.some((r) => r.id === picked)) ? picked : s.settings?.team?.auto ? "auto" : "main";
  const tasks = useMemo(() => (tab?.sessionId ? s.sessions.filter((m) => isRoleTask(m) && m.task!.of === tab.sessionId) : []), [s.sessions, tab?.sessionId]);
  const recall = useMemo(() => (data?.items ?? []).flatMap((it) => (it.kind === "message" && it.role === "user" && it.text.trim() ? [stripPlanAsk(it.text)] : [])).filter(Boolean), [data?.items]);
  const [planBy, setPlanBy] = useState<Record<string, boolean>>({});
  const planKey = tab ? tab.sessionId ?? tab.key : "";
  const planDefault = useMemo(() => {
    const queued = data?.state.queued ?? [];
    if (queued.length) return isPlanAsk(queued[queued.length - 1]!.text);
    const items = data?.items ?? [];
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      if (it.kind === "message" && it.role === "user") return isPlanAsk(it.text);
    }
    return false;
  }, [data?.items, data?.state.queued]);
  const plan = !isTask && (planBy[planKey] ?? (tab?.sessionId ? planDefault : false));
  const setPlan = (v: boolean) => planKey && setPlanBy((prev) => ({ ...prev, [planKey]: v }));
  const [moving, setMoving] = useState(false);
  const moveFolder = async (cwd: string) => {
    setMoving(false);
    if (!tab?.sessionId || !meta?.agent || cwd === meta.cwd) return;
    try {
      const model = data?.state?.configOptions.find((c) => c.category === "model")?.currentValue;
      const next = await api.handoff(tab.sessionId, meta.agent, model, cwd);
      s.retarget(tab.key, next.id);
      s.reload();
      s.toast(`Moved to ${cwd}. The agent gets the conversation with your next message.`);
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Could not move the thread.");
    }
  };

  const fork = async () => {
    if (!tab?.sessionId) return;
    try {
      const next = await api.fork(tab.sessionId, data?.state?.configOptions.find((c) => c.category === "model")?.currentValue);
      s.reload();
      s.openSession(next.id);
      s.toast("Forked. The new thread gets the conversation with your first message there.");
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Could not fork the thread.");
    }
  };
  const copyThread = async () => {
    if (!tab?.sessionId) return;
    const text = api.exportThread(tab.sessionId).then((r) => r.markdown);
    try {
      if (typeof ClipboardItem !== "undefined") await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
      else await navigator.clipboard.writeText(await text);
      s.toast("Copied the thread as Markdown.");
    }
    catch (err) { s.toast(err instanceof Error ? err.message : "Could not copy the thread."); }
  };
  const saveThread = async () => {
    if (!tab?.sessionId) return;
    try { const r = await api.saveThread(tab.sessionId); s.toast(`Saved to ${r.path.replace(/^\/(?:Users|home)\/[^/]+/, "~")}`); }
    catch (err) { s.toast(err instanceof Error ? err.message : "Could not save the thread."); }
  };
  const mod = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl+";
  const inThread = !!tab?.sessionId && !!meta && !isTask;
  const commands: Command[] = [
    { label: "New thread", hint: mod + "N", run: s.newTab },
    ...(tab && !isTask ? [{ label: plan ? "Turn off Plan first" : "Turn on Plan first", hint: "Plan, then build in a fresh thread", run: () => { setPlan(!plan); s.toast(plan ? "Plan first is off." : "Plan first is on. The agent plans and edits nothing."); } }] : []),
    ...(inThread ? [
      { label: "Fork this thread", hint: "Try another direction", run: () => void fork() },
      { label: "Move this thread to another folder", run: () => setMoving(true) },
      { label: "Copy this thread as Markdown", hint: "Messages, tools and diffs", run: () => void copyThread() },
      { label: "Save this thread to Downloads", hint: "As a Markdown file", run: () => void saveThread() },
    ] : []),
    ...(tab?.sessionId ? [{ label: "Find in this thread", hint: mod + "F", run: () => window.dispatchEvent(new Event("podyum:find")) }] : []),
    { label: "Import a Claude CLI conversation", run: () => { setSettingsAt("import"); setSettingsOpen(true); } },
    { label: "Usage and limits", run: () => { setSettingsAt("usage"); setSettingsOpen(true); } },
    { label: "Keyboard shortcuts", hint: mod + "/", run: () => setKeys(true) },
    { label: "Settings", run: () => { setSettingsAt(undefined); setSettingsOpen(true); } },
  ];

  const switchAgent = async (agent: string, model?: string) => {
    if (!tab?.sessionId || agent === s.agentFor(meta?.agent)) return;
    try {
      const next = await api.handoff(tab.sessionId, agent, model);
      s.retarget(tab.key, next.id);
      s.reload();
      s.toast(`Now with ${s.agents.find((a) => a.id === agent)?.name ?? agent}. It gets the conversation with your next message.`);
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Could not switch the agent.");
    }
  };
  const showPanel = panel !== null && hasSession;
  const narrow = useMedia("(max-width: 820px)");
  const tight = useMedia("(max-width: 1120px)");
  useEffect(() => { setMini(narrow); }, [narrow]);
  useEffect(() => { if (narrow) setMini(true); }, [narrow, tab?.key, tab?.sessionId]);
  const [panelW, setPanelW] = useState(() => Math.max(320, Number(localStorage.getItem("podyum.panelW")) || 400));
  const resizePanel = (w: number) => { const max = Math.max(360, window.innerWidth - (mini ? 0 : 264) - 420); const v = Math.round(Math.min(max, Math.max(320, w))); setPanelW(v); localStorage.setItem("podyum.panelW", String(v)); };
  const cols = `${mini || narrow ? "0px" : "264px"} minmax(0,1fr)` + (showPanel && !tight ? ` ${panelW}px` : "");
  const openPanel = (t: PanelTab) => setPanel((cur) => (cur === t ? null : t));
  const toggleTerm = () => setTerm((v) => !v);

  return (
    <div className={"app" + (tight ? " tight" : "") + (narrow ? " narrow" : "")} style={{ gridTemplateColumns: cols }}>
      <TitleBar narrow={narrow} onToggleSide={() => setMini((v) => !v)} onTogglePanel={() => setPanel((cur) => (cur ? null : "changes"))} panelOn={showPanel} canPanel={hasSession} />
      {narrow && !mini && <div className="drawer-scrim" onClick={() => setMini(true)} />}
      {(mini || narrow) && <span />}
      {mini ? null : <Sidebar sessionId={tab?.sessionId ?? undefined} folder={meta?.cwd} panel={showPanel ? panel : null} onPanel={openPanel}
        onSearch={() => setSearch(true)} termOn={term} onTerm={toggleTerm} onSettings={() => { setSettingsAt(undefined); setSettingsOpen(true); if (narrow) setMini(true); }} onHide={narrow ? undefined : () => setMini(true)} />}
      <main>
        {!narrow && <TabBar onToggleTerm={toggleTerm} termOn={term} onShowSide={mini ? () => setMini(false) : undefined} />}
        {tab && !tab.sessionId ? (
          <>
            <Launch
              agents={s.agents}
              defaultAgent={s.settings?.defaultAgent}
              plan={plan}
              onPlan={setPlan}
              onSend={(text, agent, cwd, worktree, images, also) => s.send(tab, { agent, cwd, text, worktree, images, plan, also })}
            />
            {term && <TerminalDrawer key="home" onClose={() => setTerm(false)} />}
          </>
        ) : tab ? (
          <>
            {meta?.group && <CompareBar meta={meta} />}
            <Thread sessionId={tab.sessionId!} data={data} meta={meta} tasks={tasks} />
            {term && tab.sessionId && <TerminalDrawer key={tab.sessionId} threadId={tab.sessionId} onClose={() => setTerm(false)} />}
            <Composer
              mode="thread"
              state={data?.state}
              sessionId={tab.sessionId}
              folderLabel={meta ? folderName(meta) || "Home folder" : undefined}
              onPickFolder={isTask || !meta ? undefined : () => setMoving(true)}
              recall={recall}
              mcp={isTask ? undefined : (s.settings?.mcpServers ?? []).filter((m) => m.enabled).map((m) => ({ id: m.id, name: m.name }))}
              mcpOff={meta?.mcpOff}
              onMcp={(off) => { if (tab.sessionId) api.threadMcp(tab.sessionId, off).then(() => { s.reload(); s.toast("MCP servers changed. They apply when the agent next starts."); }, (e) => s.toast(e instanceof Error ? e.message : "Could not change the MCP servers.")); }}
              agents={s.agents}
              agentId={s.agentFor(meta?.agent)}
              onAgent={isTask ? undefined : switchAgent}
              roles={isTask ? undefined : roles}
              role={role}
              onRole={(r) => tab.sessionId && setRoleBy((prev) => ({ ...prev, [tab.sessionId!]: r }))}
              plan={plan}
              onPlan={isTask ? undefined : setPlan}
              onSend={(text, files, images) => s.send(tab, { agent: meta?.agent || "", text, files, images, role: role === "main" ? undefined : role, plan })}
              onStop={() => tab.sessionId && api.cancel(tab.sessionId)}
            />
          </>
        ) : null}
      </main>
      {showPanel && tab?.sessionId && <DetailsPanel id={tab.sessionId} busy={data?.state.activeTurn ?? false} onClose={() => setPanel(null)} tab={panel!} onTab={setPanel} width={narrow ? undefined : panelW} onResize={narrow ? undefined : resizePanel} />}
      {settingsOpen && <SettingsModal initial={settingsAt} onClose={() => setSettingsOpen(false)} />}
      {moving && <FolderPicker onClose={() => setMoving(false)} onPick={moveFolder} />}
      {search && <SearchOverlay commands={commands} onClose={() => setSearch(false)} />}
      {keys && <Shortcuts onClose={() => setKeys(false)} />}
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
