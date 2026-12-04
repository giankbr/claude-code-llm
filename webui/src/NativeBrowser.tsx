import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { ThreadItem } from "./api";
import { Icon } from "./icons";
import { useStore } from "./store";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type Tab = { id: string; url: string; title?: string; loading?: boolean; agent?: boolean };
type Port = { port: number; command: string; cwd?: string; here?: boolean };
type Bounds = { x: number; y: number; w: number; h: number };

const KEY = "podyum.btabs";
const SIZES = [{ id: "fit", label: "Fit" }, { id: "phone", label: "Phone", w: 390 }, { id: "tablet", label: "Tablet", w: 820 }] as const;

const invoke = (): Invoke | undefined => (window as unknown as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__?.invoke;
export const hasNativeBrowser = () => !!invoke() && document.documentElement.classList.contains("desktop-mac");
const call = (cmd: string, args?: Record<string, unknown>) => invoke()!(cmd, args);

const newId = () => Math.random().toString(36).slice(2, 10);
const host = (u: string) => { try { return new URL(u).host; } catch { return u; } };

function load(): { tabs: Tab[]; active: string | null } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "null") as { tabs?: Tab[]; active?: string } | null;
    const tabs = (v?.tabs ?? []).filter((t) => typeof t?.id === "string" && /^[a-z0-9]+$/.test(t.id) && typeof t.url === "string").map((t) => ({ id: t.id, url: t.url, title: t.title, agent: t.agent }));
    return { tabs, active: tabs.some((t) => t.id === v?.active) ? v!.active! : tabs[0]?.id ?? null };
  } catch { return { tabs: [], active: null }; }
}

async function resolve(raw: string): Promise<string | null> {
  const v = raw.trim();
  if (!v) return null;
  if (/^(\/|~|file:\/\/)/.test(v)) {
    const r = await api.preview({ path: v });
    return r.url.replace(/\/$/, "") + r.path;
  }
  const port = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)?:(\d{2,5})(\/.*)?$/.exec(v);
  if (port) return `http://localhost:${port[1]}${port[2] ?? "/"}`;
  if (/^\d{2,5}$/.test(v)) return `http://localhost:${v}/`;
  if (/^https?:\/\//i.test(v)) return v;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/.*)?$/i.test(v)) return "http://" + v;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(v)) return "https://" + v;
  return "https://duckduckgo.com/?q=" + encodeURIComponent(v);
}

function agentVisit(items: ThreadItem[] | undefined): { id: string; url: string } | null {
  if (!items) return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "tool" && /navigate/i.test(it.title) && /^https?:\/\//i.test(it.detail)) return { id: it.id, url: it.detail };
  }
  return null;
}

function Favicon({ tab }: { tab: Tab }) {
  const [bad, setBad] = useState(false);
  let src = "";
  try { const u = new URL(tab.url); if (/^https?:$/.test(u.protocol) && !/^(localhost|127\.0\.0\.1)$/.test(u.hostname)) src = `${u.origin}/favicon.ico`; } catch {  }
  const letter = (tab.title || host(tab.url)).replace(/^www\./, "").charAt(0).toUpperCase() || "?";
  return src && !bad ? <img src={src} alt="" onError={() => setBad(true)} /> : <span className="nbt-l">{letter}</span>;
}

export function NativeBrowser({ id }: { id: string }) {
  const s = useStore();
  const init = useRef(load());
  const [tabs, setTabs] = useState<Tab[]>(init.current.tabs);
  const [active, setActive] = useState<string | null>(init.current.active);
  const [typed, setTyped] = useState("");
  const [err, setErr] = useState("");
  const [size, setSize] = useState<(typeof SIZES)[number]["id"]>("fit");
  const [ports, setPorts] = useState<Port[] | null>(null);
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const view = useRef<HTMLDivElement>(null);
  const last = useRef("");
  const opening = useRef(false);
  const tab = tabs.find((t) => t.id === active) ?? null;
  const visit = agentVisit(s.thread(id)?.items);
  const seenVisit = useRef<string | null | undefined>(undefined);

  useEffect(() => { localStorage.setItem(KEY, JSON.stringify({ tabs: tabs.map(({ loading: _l, ...t }) => t), active })); }, [tabs, active]);
  useEffect(() => { setTyped(tab ? tab.url : ""); }, [tab?.id, tab?.url]);

  useEffect(() => {
    (window as unknown as { podyumBrowser?: (m: { id: string; url?: string; title?: string; loading?: boolean }) => void }).podyumBrowser = (m) => {
      setTabs((list) => list.map((t) => t.id !== m.id ? t : { ...t, ...(m.url ? { url: m.url } : {}), ...(m.title !== undefined ? { title: m.title } : {}), ...(m.loading !== undefined ? { loading: m.loading } : {}) }));
    };
    return () => { void call("browser_hide_all").catch(() => {}); };
  }, []);

  const bounds = (): Bounds | null => {
    const el = view.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) return null;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const top = document.elementFromPoint(cx, cy);
    if (!top || !el.contains(top)) return null;
    const want = SIZES.find((x) => x.id === size && "w" in x) as { w: number } | undefined;
    const w = want ? Math.min(want.w, r.width) : r.width;
    return { x: Math.round(r.left + (r.width - w) / 2), y: Math.round(r.top), w: Math.round(w), h: Math.round(r.height) };
  };

  const open = async (t: Tab) => {
    const b = bounds();
    if (!b || opening.current) return;
    opening.current = true;
    try {
      await call("browser_open", { id: t.id, url: t.url, bounds: b });
      setOpened((o) => new Set(o).add(t.id));
      last.current = `${t.id}:${JSON.stringify(b)}`;
      setErr("");
    } catch (e) { setErr(String(e)); }
    finally { opening.current = false; }
  };

  useEffect(() => {
    let stop = false;
    const tick = () => {
      if (stop) return;
      const b = bounds();
      const key = tab ? `${tab.id}:${JSON.stringify(b)}` : "none";
      if (key !== last.current) {
        if (tab && b && !opened.has(tab.id)) void open(tab);
        else {
          last.current = key;
          void call("browser_place", { id: tab?.id ?? "none", bounds: b }).catch(() => {});
        }
      }
    };
    tick();
    const t = setInterval(tick, 250);
    window.addEventListener("resize", tick);
    return () => { stop = true; clearInterval(t); window.removeEventListener("resize", tick); };
  }, [tab?.id, opened, size]);

  const scan = () => api.previewPorts(id).then((r) => setPorts(r.ports)).catch(() => setPorts([]));
  useEffect(() => { void scan(); }, [id]);

  const addTab = (url: string, agent = false) => {
    const t: Tab = { id: newId(), url, ...(agent ? { agent: true } : {}) };
    setTabs((l) => [...l, t]);
    setActive(t.id);
    return t;
  };

  const navigate = async (raw: string, fresh = false) => {
    let url: string | null;
    try { url = await resolve(raw); } catch (e) { setErr(e instanceof Error ? e.message : "Could not open that."); return; }
    if (!url) return;
    if (!tab || fresh) { addTab(url); return; }
    setTabs((l) => l.map((t) => t.id === tab.id ? { ...t, url } : t));
    if (opened.has(tab.id)) void open({ ...tab, url });
  };

  useEffect(() => {
    if (seenVisit.current === undefined) { seenVisit.current = visit?.id ?? null; if (!visit || tabs.some((t) => t.url === visit.url)) return; }
    else if (!visit || visit.id === seenVisit.current) return;
    seenVisit.current = visit.id;
    const mine = tabs.find((t) => t.agent);
    if (mine) {
      setTabs((l) => l.map((t) => t.id === mine.id ? { ...t, url: visit.url } : t));
      setActive(mine.id);
      if (opened.has(mine.id)) void open({ ...mine, url: visit.url });
    } else addTab(visit.url, true);
  }, [visit?.id]);

  const close = (t: Tab) => {
    void call("browser_close", { id: t.id }).catch(() => {});
    setOpened((o) => { const n = new Set(o); n.delete(t.id); return n; });
    setTabs((l) => {
      const rest = l.filter((x) => x.id !== t.id);
      if (active === t.id) { const at = l.findIndex((x) => x.id === t.id); setActive(rest[Math.min(at, rest.length - 1)]?.id ?? null); }
      return rest;
    });
  };

  const go = (action: "back" | "forward" | "reload") => { if (tab && opened.has(tab.id)) void call("browser_go", { id: tab.id, action }).catch(() => {}); };

  return (
    <div className="brw nbw">
      <div className="brw-bar">
        <button className="iconbtn" title="Back" aria-label="Back" disabled={!tab} onClick={() => go("back")}><Icon.chevron className="nb-back" /></button>
        <button className="iconbtn" title="Forward" aria-label="Forward" disabled={!tab} onClick={() => go("forward")}><Icon.chevron className="nb-fwd" /></button>
        <button className="iconbtn" title="Reload" aria-label="Reload" onClick={() => { go("reload"); void scan(); }}><Icon.retry /></button>
        <input className="brw-url" value={typed} placeholder="Search or type an address, :5173 or ~/site/index.html" spellCheck={false}
          onChange={(e) => setTyped(e.target.value)} onFocus={(e) => e.target.select()} onKeyDown={(e) => { if (e.key === "Enter") void navigate(typed, e.metaKey); if (e.key === "Escape") setTyped(tab?.url ?? ""); }} />
        <div className="brw-sizes">{SIZES.map((x) => <button key={x.id} className={size === x.id ? "on" : ""} onClick={() => setSize(x.id)}>{x.label}</button>)}</div>
        {tab && <button className="iconbtn" title="Open in your browser" aria-label="Open in your browser" onClick={() => window.open(tab.url, "_blank")}><Icon.ext /></button>}
      </div>
      {ports && ports.length > 0 && (
        <div className="brw-ports">
          {ports.slice(0, 8).map((p) => (
            <button key={p.port} className={(tab && host(tab.url).endsWith(`:${p.port}`) ? "on " : "") + (p.here ? "here" : "")} title={`${p.command}${p.cwd ? " in " + p.cwd : ""}`} onClick={() => void navigate(`:${p.port}`)}>
              :{p.port} <span>{p.command}</span>
            </button>
          ))}
        </div>
      )}
      {err && <div className="notice" style={{ padding: "8px 12px" }}>{err}</div>}
      <div className="nbw-body">
        <nav className="nbt" aria-label="Browser tabs">
          {tabs.map((t) => (
            <div key={t.id} className={"nbt-i" + (t.id === active ? " on" : "")} title={`${t.title || host(t.url)}\n${t.url}`}>
              <button className="nbt-b" onClick={() => setActive(t.id)} aria-label={t.title || host(t.url)}>
                <Favicon tab={t} />
                {t.loading && <i className="nbt-spin" />}
                {t.agent && <b className="nbt-ag" />}
              </button>
              <button className="nbt-x" aria-label={`Close ${t.title || host(t.url)}`} onClick={() => close(t)}><Icon.x /></button>
            </div>
          ))}
          <button className="nbt-add" title="New tab" aria-label="New tab" onClick={() => addTab("https://duckduckgo.com/")}><Icon.plus /></button>
        </nav>
        <div className="brw-view nbw-view" ref={view}>
          {!tab && (
            <div className="brw-empty">
              <Icon.monitor />
              <p>A real browser, kept in this panel. Type an address above. Pages the agent opens show up here in their own tab.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
