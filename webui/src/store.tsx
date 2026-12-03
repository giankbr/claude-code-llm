import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { api } from "./api";
import { uiPrefs } from "./api";
import type { AgentInfo, PlanUsage, SessionMeta, Settings, ThreadItem, ThreadState, UiPrefs } from "./api";

export type Tab = { key: string; sessionId: string | null };

export type ThreadData = { items: ThreadItem[]; state: ThreadState; rev: number };

type Store = {
  /** The agents offered: without the Claude accounts that are not used. */
  agents: AgentInfo[];
  /** Every agent found, unused Claude accounts included. */
  allAgents: AgentInfo[];
  /** The agent a thread really runs on: an unused Claude account stands for the one in use. */
  agentFor: (id: string | undefined) => string | undefined;
  refreshAgents: () => Promise<void>;
  /** Plan limits per Claude account; empty until first read. */
  limits: PlanUsage[];
  refreshLimits: (force?: boolean) => Promise<void>;
  /** Why the limits could not be read, when they could not. */
  limitsError: string;
  /** Take settings the server returned from another route. */
  adoptSettings: (s: Settings) => void;
  sessions: SessionMeta[];
  settings: Settings | null;
  tabs: Tab[];
  activeKey: string;
  activeTab: Tab | undefined;
  openApps: { id: string; name: string }[];
  toast: (msg: string) => void;
  toastMsg: string | null;

  openSession: (id: string) => void;
  newTab: () => void;
  closeTab: (key: string) => void;
  setActive: (key: string) => void;

  thread: (id: string) => ThreadData | undefined;
  send: (tab: Tab, opts: { agent: string; cwd?: string; text: string; worktree?: boolean; files?: string[]; role?: string }) => Promise<void>;
  /** Show another session in a tab (the thread continued with another agent). */
  retarget: (key: string, sessionId: string) => void;
  reload: () => void;
  saveSettings: (p: Partial<Settings>) => Promise<void>;
  /** Change some GUI preferences, keeping the rest. */
  saveUi: (p: UiPrefs) => Promise<void>;
  saveServers: (list: Settings["mcpServers"]) => Promise<void>;
  removeSession: (id: string) => Promise<void>;
};

const Ctx = createContext<Store | null>(null);
export const useStore = () => {
  const s = useContext(Ctx);
  if (!s) throw new Error("no store");
  return s;
};

const CHAT_WIDTH = { narrow: "680px", normal: "768px", wide: "920px" } as const;

function applyLook(s: Settings) {
  const r = document.documentElement;
  r.dataset.theme = s.theme === "light" ? "light" : "dark";
  const px = s.textSize === "small" ? "13px" : s.textSize === "large" ? "15px" : "14px";
  r.style.setProperty("--read", px);
  if (s.accent) r.style.setProperty("--accent", s.accent);
  else r.style.removeProperty("--accent");
  const ui = uiPrefs(s);
  r.dataset.sbar = ui.statusBar;
  r.dataset.bubble = ui.bubble;
  r.style.setProperty("--chat", CHAT_WIDTH[ui.chatWidth]);
  r.dataset.font = ui.font;
  r.dataset.mono = ui.monoFont;
  // A local family goes first; the bundled symbols and the system monospace stay as fallbacks.
  if (ui.monoFont === "custom" && ui.monoFontName) r.style.setProperty("--fmono", `"${ui.monoFontName.replace(/["\\]/g, "")}", "Symbols Nerd Font Mono", ui-monospace, "SF Mono", Menlo, monospace`);
  else r.style.removeProperty("--fmono");
  if (ui.font === "custom" && ui.fontName) r.style.setProperty("--fsans", `"${ui.fontName.replace(/["\\]/g, "")}", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`);
  else r.style.removeProperty("--fsans");
}

let tabSeq = 1;

export function StoreProvider({ children }: { children: ReactNode }) {
  const [allAgents, setAgents] = useState<AgentInfo[]>([]);
  const agents = useMemo(() => allAgents.filter((a) => !a.hidden), [allAgents]);
  const agentFor = useCallback((id: string | undefined) => (id ? allAgents.find((a) => a.id === id)?.use ?? id : id), [allAgents]);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [openApps, setOpenApps] = useState<{ id: string; name: string }[]>([]);
  const [tabs, setTabs] = useState<Tab[]>([{ key: "new-0", sessionId: null }]);
  const [activeKey, setActiveKey] = useState("new-0");
  const [threads, setThreads] = useState<Record<string, ThreadData>>({});
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef(0);

  const [limits, setLimits] = useState<PlanUsage[]>([]);
  const [limitsError, setLimitsError] = useState("");
  const refreshLimits = useCallback((force?: boolean) => api.limits(force).then((r) => { setLimits(r.accounts); setLimitsError(""); }, (e) => setLimitsError(e instanceof Error ? e.message : "Could not read the limits.")), []);
  const adoptSettings = useCallback((s: Settings) => { setSettings(s); applyLook(s); }, []);
  // The limits move slowly: read them once the page is up, then every ten minutes.
  useEffect(() => {
    const first = window.setTimeout(() => refreshLimits(), 4000);
    const t = window.setInterval(() => refreshLimits(), 600_000);
    return () => { window.clearTimeout(first); window.clearInterval(t); };
  }, [refreshLimits]);

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 2600);
  }, []);

  const reload = useCallback(() => { api.list().then(setSessions).catch(() => {}); }, []);

  // initial load
  useEffect(() => {
    api.agents().then(setAgents).catch(() => {});
    api.openApps().then((r) => setOpenApps(r.apps)).catch(() => {});
    api.settings().then((s) => { setSettings(s); applyLook(s); }).catch(() => {});
    reload();
  }, [reload]);

  // poll the session list
  useEffect(() => {
    const t = window.setInterval(reload, 1600);
    return () => window.clearInterval(t);
  }, [reload]);

  const activeTab = tabs.find((t) => t.key === activeKey);
  const activeSession = activeTab?.sessionId ?? null;

  // poll the active thread incrementally
  useEffect(() => {
    if (!activeSession) return;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      const cur = threadsRef.current[activeSession];
      try {
        const r = await api.thread(activeSession, cur ? cur.rev : 0);
        if (stop) return;
        setThreads((prev) => {
          const old = prev[activeSession];
          const byId = new Map((old?.items ?? []).map((i) => [i.id, i]));
          for (const it of r.items) byId.set(it.id, it);
          const items = [...byId.values()].sort((a, b) => a.ts - b.ts || a.rev - b.rev);
          return { ...prev, [activeSession]: { items, state: r.state, rev: Math.max(old?.rev ?? 0, r.rev) } };
        });
      } catch { /* keep trying */ }
    };
    tick();
    const t = window.setInterval(tick, 900);
    return () => { stop = true; window.clearInterval(t); };
  }, [activeSession]);

  const threadsRef = useRef(threads);
  threadsRef.current = threads;

  const openSession = useCallback((id: string) => {
    setTabs((prev) => {
      const ex = prev.find((t) => t.sessionId === id);
      if (ex) { setActiveKey(ex.key); return prev; }
      const key = `s-${id}`;
      setActiveKey(key);
      return [...prev, { key, sessionId: id }];
    });
  }, []);

  const newTab = useCallback(() => {
    const key = `new-${tabSeq++}`;
    setTabs((prev) => [...prev, { key, sessionId: null }]);
    setActiveKey(key);
  }, []);

  const closeTab = useCallback((key: string) => {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.key === key);
      if (idx < 0) return prev;
      const next = prev.filter((t) => t.key !== key);
      const ensured = next.length ? next : [{ key: `new-${tabSeq++}`, sessionId: null }];
      setActiveKey((ak) => ak === key ? (ensured[Math.max(0, idx - 1)] ?? ensured[0]).key : ak);
      return ensured;
    });
  }, []);

  const retarget = useCallback((key: string, sessionId: string) => {
    setTabs((prev) => prev.map((t) => (t.key === key ? { ...t, sessionId } : t)));
  }, []);

  const send = useCallback(async (tab: Tab, opts: { agent: string; cwd?: string; text: string; worktree?: boolean; files?: string[]; role?: string }) => {
    let sessionId = tab.sessionId;
    if (!sessionId) {
      const meta = await api.spawn({ agent: opts.agent, cwd: opts.cwd, prompt: opts.text, worktree: opts.worktree });
      sessionId = meta.id;
      setSessions((prev) => [meta, ...prev.filter((s) => s.id !== meta.id)]);
      setTabs((prev) => prev.map((t) => t.key === tab.key ? { ...t, sessionId: meta.id } : t));
      reload();
      return;
    }
    try {
      const r = await api.prompt(sessionId, opts.text, opts.files, opts.role);
      if (r.routed) {
        const role = settingsRef.current?.roles?.find((x) => x.id === r.routed!.role);
        toast(`Sent to ${role?.name ?? r.routed.role}.`);
      } else if (r.queued) toast("Queued. It will send when the current turn ends.");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not send the message.");
    }
    reload();
  }, [reload, toast]);

  const saveSettings = useCallback(async (p: Partial<Settings>) => {
    // Apply right away so theme/accent/text size change without waiting on the round-trip.
    setSettings((prev) => {
      const merged = prev ? { ...prev, ...p } : prev;
      if (merged) applyLook(merged);
      return merged;
    });
    try {
      const s = await api.saveSettings(p);
      setSettings(s); applyLook(s);
    } catch { /* keep the optimistic value */ }
  }, []);

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const refreshAgents = useCallback(() => api.agents().then(setAgents).catch(() => {}), []);
  const saveUi = useCallback((p: UiPrefs) => saveSettings({ ui: { ...(settingsRef.current?.ui ?? {}), ...p } }), [saveSettings]);

  // Throws on a rejected value so the MCP editor can show the server's message.
  const saveServers = useCallback(async (list: Settings["mcpServers"]) => {
    const s = await api.saveSettings({ mcpServers: list });
    setSettings(s); applyLook(s);
  }, []);

  const removeSession = useCallback(async (id: string) => {
    setTabs((prev) => {
      const closed = prev.find((t) => t.sessionId === id);
      if (closed) {
        const next = prev.filter((t) => t.key !== closed.key);
        const ensured = next.length ? next : [{ key: `new-${tabSeq++}`, sessionId: null }];
        setActiveKey((ak) => ak === closed.key ? ensured[ensured.length - 1].key : ak);
        return ensured;
      }
      return prev;
    });
    setSessions((prev) => prev.filter((m) => m.id !== id));
    try { await api.remove(id); } finally { reload(); }
  }, [reload]);

  const value = useMemo<Store>(() => ({
    allAgents, agentFor, limits, limitsError, refreshLimits, adoptSettings, refreshAgents, agents, sessions, settings, tabs, activeKey, activeTab, openApps, toast, toastMsg,
    openSession, newTab, closeTab, setActive: setActiveKey,
    thread: (id) => threads[id], send, retarget, reload, saveSettings, saveUi, saveServers, removeSession,
  }), [allAgents, agentFor, limits, limitsError, refreshLimits, adoptSettings, refreshAgents, saveUi, agents, sessions, settings, tabs, activeKey, activeTab, openApps, toast, toastMsg, openSession, newTab, closeTab, threads, send, retarget, reload, saveSettings, saveServers, removeSession]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
