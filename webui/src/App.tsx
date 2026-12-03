import { useMemo, useState } from "react";
import { api } from "./api";
import type { SessionMeta, Settings as SettingsT } from "./api";
import { StoreProvider, useStore } from "./store";
import { Thread } from "./Thread";
import { Composer } from "./Composer";
import { Launch } from "./Launch";
import { Icon, useOutside } from "./ui";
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

function AgentMark() { return <Icon.spark className="agentmark" />; }

function Sidebar() {
  const s = useStore();
  const [tab, setTab] = useState<"projects" | "chats">("chats");
  const [q, setQ] = useState("");
  const [showSettings, setShowSettings] = useState(false);

  const threads = s.sessions.filter((m) => m.transport === "acp" && !m.attachedTo && !m.archived);
  const filtered = q ? threads.filter((m) => title(m).toLowerCase().includes(q.toLowerCase())) : threads;
  const sorted = [...filtered].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));

  const groups = useMemo(() => {
    if (tab === "projects") {
      const by = new Map<string, SessionMeta[]>();
      for (const m of sorted) { const k = folderName(m) || "No folder"; (by.get(k) ?? by.set(k, []).get(k)!).push(m); }
      return [...by.entries()];
    }
    return [["TODAY", sorted]] as [string, SessionMeta[]][];
  }, [sorted, tab]);

  return (
    <aside className="side">
      <div className="side-top">
        <button className="side-row" onClick={s.newTab}><Icon.edit /> New thread</button>
        <button className="side-row"><Icon.search /> Search</button>
      </div>
      <div className="seg">
        <button className={tab === "projects" ? "on" : ""} onClick={() => setTab("projects")}><Icon.folder /> Projects</button>
        <button className={tab === "chats" ? "on" : ""} onClick={() => setTab("chats")}><Icon.chat /> Chats</button>
      </div>
      <div className="side-head"><span>{tab === "projects" ? "Projects" : "Chats"}</span><button onClick={s.newTab}><Icon.plus /></button></div>
      {tab === "chats" && (
        <div className="side-search"><Icon.search /><input placeholder="Search chats…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      )}
      <div className="side-list">
        {groups.map(([g, list]) => (
          <div key={g}>
            <div className="side-group">{g}</div>
            {list.map((m) => (
              <button key={m.id} className={"trow" + (s.activeTab?.sessionId === m.id ? " sel" : "")} onClick={() => s.openSession(m.id)}>
                <span className="mark"><AgentMark /></span>
                <span className="nm">{title(m)}</span>
                <span className="meta">{folderName(m)} {rel(m.ts)}</span>
              </button>
            ))}
            {list.length === 0 && <div className="notice" style={{ padding: "6px 10px" }}>No threads yet.</div>}
          </div>
        ))}
      </div>
      <div className="side-foot"><button className="iconbtn" onClick={() => setShowSettings(true)}><Icon.gear /></button></div>
      {showSettings && <Settings onClose={() => setShowSettings(false)} />}
    </aside>
  );
}

const ACCENTS = ["#0d74ce", "#7c4ddb", "#d9480f", "#2f9e44", "#e8590c", "#c2255c", "#1098ad"];

function Settings({ onClose }: { onClose: () => void }) {
  const s = useStore();
  const ref = useOutside(onClose);
  const st = s.settings;
  if (!st) return null;
  const Seg = ({ val, opts, onPick }: { val: string; opts: [string, string][]; onPick: (v: string) => void }) => (
    <div className="seg" style={{ padding: 0, gap: 6 }}>
      {opts.map(([v, l]) => <button key={v} className={v === val ? "on" : ""} onClick={() => onPick(v)}>{l}</button>)}
    </div>
  );
  return (
    <div className="scrim" style={{ zIndex: 70, display: "grid", placeItems: "center", background: "rgba(0,0,0,.45)" }}>
      <div ref={ref} style={{ width: 460, background: "var(--popover)", border: "1px solid var(--popover-edge)", borderRadius: 12, boxShadow: "var(--shadow-pop)", overflow: "hidden" }}>
        <div style={{ padding: "13px 16px", borderBottom: "1px solid var(--border)", fontWeight: 600 }}>Settings</div>
        <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 18 }}>
          <div>
            <div style={{ color: "var(--mfg)", fontSize: 12, marginBottom: 8 }}>Theme</div>
            <Seg val={st.theme} opts={[["dark", "Dark"], ["light", "Light"]]} onPick={(v) => s.saveSettings({ theme: v as "dark" | "light" })} />
          </div>
          <div>
            <div style={{ color: "var(--mfg)", fontSize: 12, marginBottom: 8 }}>Accent</div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {ACCENTS.map((c) => (
                <button key={c} onClick={() => s.saveSettings({ accent: c })} title={c}
                  style={{ width: 26, height: 26, borderRadius: 7, background: c, border: st.accent === c || (!st.accent && c === "#0d74ce") ? "2px solid var(--fg)" : "2px solid transparent", cursor: "pointer" }} />
              ))}
            </div>
          </div>
          <div>
            <div style={{ color: "var(--mfg)", fontSize: 12, marginBottom: 8 }}>Text size</div>
            <Seg val={st.textSize} opts={[["small", "Small"], ["normal", "Normal"], ["large", "Large"]]} onPick={(v) => s.saveSettings({ textSize: v as SettingsT["textSize"] })} />
          </div>
        </div>
        <div style={{ padding: 12, borderTop: "1px solid var(--border)", display: "flex", justifyContent: "flex-end" }}>
          <button className="pill" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}

function TabBar({ onToggleSide }: { onToggleSide: () => void }) {
  const s = useStore();
  return (
    <div className="tabbar">
      <button className="iconbtn" onClick={onToggleSide} title="Toggle sidebar"><Icon.side /></button>
      {s.tabs.map((t) => {
        const m = t.sessionId ? s.sessions.find((x) => x.id === t.sessionId) : undefined;
        return (
          <button key={t.key} className={"tab" + (t.key === s.activeKey ? " sel" : "")} onClick={() => s.setActive(t.key)}>
            <AgentMark />
            <span className="nm">{m ? title(m) : "New thread"}</span>
            <span className="x" onClick={(e) => { e.stopPropagation(); s.closeTab(t.key); }}><Icon.x /></span>
          </button>
        );
      })}
      <div className="grow" />
      <button className="iconbtn" title="Terminal"><Icon.terminal /></button>
      <button className="iconbtn" title="Details panel"><Icon.panel /></button>
      <button className="iconbtn" onClick={s.newTab} title="New thread"><Icon.plus /></button>
    </div>
  );
}

function StatusBar({ meta }: { meta: SessionMeta | undefined }) {
  const s = useStore();
  const vscode = s.openApps.find((a) => a.id === "vscode") || s.openApps[0];
  return (
    <div className="statbar">
      <button className="sb"><Icon.server /> {meta ? folderName(meta) : "Home"}</button>
      <button className="sb"><Icon.folder /> ~</button>
      <div className="sp" />
      {meta && vscode && <button className="sb" onClick={() => api.open(meta.id, vscode.id)}><Icon.ext /> Open in {vscode.name}</button>}
      <button className="sb"><Icon.terminal /></button>
      <button className="sb"><Icon.bell /></button>
      <button className="sb"><Icon.gear /></button>
    </div>
  );
}

function Main() {
  const s = useStore();
  const [mini, setMini] = useState(false);
  const tab = s.activeTab;
  const meta = tab?.sessionId ? s.sessions.find((x) => x.id === tab.sessionId) : undefined;
  const data = tab?.sessionId ? s.thread(tab.sessionId) : undefined;

  return (
    <div className={"app" + (mini ? " mini" : "")} style={{ ["--sw" as string]: mini ? "0px" : "248px" }}>
      {!mini && <Sidebar />}
      <main>
        <TabBar onToggleSide={() => setMini((v) => !v)} />
        {tab && !tab.sessionId ? (
          <Launch
            agents={s.agents}
            defaultAgent={s.settings?.defaultAgent}
            onSend={(text, agent, cwd) => s.send(tab, { agent, cwd, text })}
          />
        ) : tab ? (
          <>
            <Thread sessionId={tab.sessionId!} data={data} meta={meta} />
            <Composer
              mode="thread"
              state={data?.state}
              sessionId={tab.sessionId}
              onSend={(text) => s.send(tab, { agent: meta?.agent || "", text })}
              onStop={() => tab.sessionId && api.cancel(tab.sessionId)}
            />
          </>
        ) : null}
        <StatusBar meta={meta} />
      </main>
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
