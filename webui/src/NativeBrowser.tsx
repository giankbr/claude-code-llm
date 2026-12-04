import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "./api";
import type { ThreadItem } from "./api";
import { Icon } from "./icons";
import { useStore } from "./store";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type Tab = { id: string; url: string; title?: string; loading?: boolean; agent?: boolean; thread?: string; driving?: boolean };
type Bounds = { x: number; y: number; w: number; h: number };
type State = { tabs: Tab[]; active: string | null };

const KEY = "podyum.btabs";
const SIZES = [{ id: "fit", label: "Fit" }, { id: "phone", label: "Phone", w: 390 }, { id: "tablet", label: "Tablet", w: 820 }] as const;

const invoke = (): Invoke | undefined => (window as unknown as { __TAURI_INTERNALS__?: { invoke: Invoke } }).__TAURI_INTERNALS__?.invoke;
export const hasNativeBrowser = () => !!invoke() && document.documentElement.classList.contains("desktop-mac");
const call = (cmd: string, args?: Record<string, unknown>) => invoke()!(cmd, args);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const newId = () => Math.random().toString(36).slice(2, 10);
const host = (u: string) => { try { return new URL(u).host; } catch { return u; } };
const nameOf = (t: Tab) => t.title || (t.url ? host(t.url) : "New tab");
const agentTabId = (sessionId: string) => "ag" + sessionId.replace(/[^a-z0-9]/gi, "").slice(0, 30);

function load(): State {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "null") as { tabs?: Tab[]; active?: string } | null;
    const tabs = (v?.tabs ?? []).filter((t) => typeof t?.id === "string" && /^[a-z0-9]+$/i.test(t.id) && typeof t.url === "string").map((t) => ({ id: t.id, url: t.url, title: t.title, agent: t.agent, thread: t.thread }));
    return { tabs, active: tabs.some((t) => t.id === v?.active) ? v!.active! : tabs[0]?.id ?? null };
  } catch { return { tabs: [], active: null }; }
}

let state: State = load();
const subs = new Set<() => void>();
function update(f: (s: State) => State) {
  state = f(state);
  localStorage.setItem(KEY, JSON.stringify({ tabs: state.tabs.map(({ loading: _l, driving: _d, ...t }) => t), active: state.active }));
  subs.forEach((x) => x());
}
const patchTab = (id: string, p: Partial<Tab>) => update((s) => ({ ...s, tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...p } : t)) }));
const useTabs = () => useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => state);

if (typeof window !== "undefined") {
  (window as unknown as { podyumBrowser?: (m: { id: string; url?: string; title?: string; loading?: boolean }) => void }).podyumBrowser = (m) => {
    if (!state.tabs.some((t) => t.id === m.id)) return;
    patchTab(m.id, { ...(m.url && m.url !== "about:blank" ? { url: m.url } : {}), ...(m.title !== undefined ? { title: m.title } : {}), ...(m.loading !== undefined ? { loading: m.loading } : {}) });
  };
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
  return "https://www.google.com/search?q=" + encodeURIComponent(v);
}

const READ_JS = `(() => {
  const seen = (el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none"; };
  document.querySelectorAll("[data-podyum-ref]").forEach((e) => e.removeAttribute("data-podyum-ref"));
  const out = []; let n = 0;
  for (const el of document.querySelectorAll('a[href],button,input,textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=option],[contenteditable=true]')) {
    if (out.length >= 150) break;
    if (!seen(el) || el.disabled || (el.type === "hidden")) continue;
    const ref = ++n; el.setAttribute("data-podyum-ref", String(ref));
    const tag = el.tagName.toLowerCase(); const type = el.getAttribute("type");
    const name = (el.getAttribute("aria-label") || el.innerText || el.value || el.placeholder || el.title || el.getAttribute("name") || "").replace(/\\s+/g, " ").trim().slice(0, 80);
    const href = tag === "a" ? " -> " + (el.getAttribute("href") || "").slice(0, 100) : "";
    out.push("[" + ref + "] " + tag + (type ? ":" + type : "") + " " + JSON.stringify(name) + href);
  }
  const text = (document.body ? document.body.innerText : "").replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, 8000);
  return "Page: " + document.title + "\\nAddress: " + location.href + "\\n\\nText:\\n" + text + "\\n\\nElements:\\n" + (out.join("\\n") || "(none)");
})()`;

const el = (ref: number) => `document.querySelector('[data-podyum-ref="${Number(ref)}"]')`;
const CLICK_JS = (ref: number) => `(() => { const e = ${el(ref)}; if (!e) return "No element [${Number(ref)}]. Call read again."; e.scrollIntoView({ block: "center" }); if (e.focus) e.focus(); e.click(); return "ok"; })()`;
const TYPE_JS = (ref: number, text: string, submit: boolean) => `(() => {
  const e = ${el(ref)}; if (!e) return "No element [${Number(ref)}]. Call read again.";
  e.scrollIntoView({ block: "center" }); e.focus();
  const v = ${JSON.stringify(text)};
  if (e.isContentEditable) { e.textContent = v; e.dispatchEvent(new InputEvent("input", { bubbles: true })); }
  else { const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : e instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; const d = Object.getOwnPropertyDescriptor(proto, "value"); if (d && d.set) d.set.call(e, v); else e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); }
  if (${submit ? "true" : "false"}) { for (const t of ["keydown", "keypress", "keyup"]) e.dispatchEvent(new KeyboardEvent(t, { key: "Enter", code: "Enter", keyCode: 13, bubbles: true })); if (e.form) { if (e.form.requestSubmit) e.form.requestSubmit(); else e.form.submit(); } }
  return "ok";
})()`;
const PRESS_JS = (key: string) => `(() => { const t = document.activeElement || document.body; for (const k of ["keydown", "keypress", "keyup"]) t.dispatchEvent(new KeyboardEvent(k, { key: ${JSON.stringify(key)}, bubbles: true })); return "ok"; })()`;

async function evalIn(id: string, js: string): Promise<string> {
  const raw = (await call("browser_eval", { id, js })) as string;
  try { const v = JSON.parse(raw); return typeof v === "string" ? v : JSON.stringify(v); } catch { return raw; }
}

async function settle(id: string, from?: string) {
  await sleep(300);
  if (from) {
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      try { if ((await evalIn(id, "location.href")) !== from) break; } catch { break; }
      await sleep(150);
    }
  }
  await sleep(200);
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    try { if ((await evalIn(id, "document.readyState")) === "complete") return; } catch {  }
    await sleep(300);
  }
}

const where = (id: string) => evalIn(id, `"Now at " + location.href + " (" + document.title + ")"`).catch(() => "");

async function runCall(c: { sessionId: string; op: string; args: Record<string, unknown> }): Promise<unknown> {
  const id = agentTabId(c.sessionId);
  const tab = state.tabs.find((t) => t.id === id);
  const a = c.args;
  if (c.op !== "open" && !tab) return "No page is open yet. Call open first.";
  switch (c.op) {
    case "open": {
      const url = await resolve(String(a.url ?? ""));
      if (!url || !/^https?:/i.test(url)) return "Give a web address.";
      if (!tab) update((s) => ({ tabs: [...s.tabs, { id, url, agent: true, thread: c.sessionId }], active: s.active ?? id }));
      else patchTab(id, { url });
      await call("browser_ensure", { id, url });
      await settle(id);
      return evalIn(id, READ_JS);
    }
    case "read":
      await call("browser_ensure", { id });
      return evalIn(id, READ_JS);
    case "click": {
      const before = await evalIn(id, "location.href").catch(() => "");
      const r = await evalIn(id, CLICK_JS(Number(a.ref)));
      if (r !== "ok") return r;
      await settle(id, before);
      return `Clicked [${Number(a.ref)}]. ${await where(id)}`;
    }
    case "type": {
      const r = await evalIn(id, TYPE_JS(Number(a.ref), String(a.text ?? ""), a.submit === true));
      if (r !== "ok") return r;
      if (a.submit === true) await settle(id);
      return `Typed into [${Number(a.ref)}]. ${await where(id)}`;
    }
    case "press":
      await evalIn(id, PRESS_JS(String(a.key ?? "Enter")));
      await settle(id);
      return `Pressed ${String(a.key ?? "Enter")}. ${await where(id)}`;
    case "scroll":
      await evalIn(id, `window.scrollBy(0, ${a.direction === "up" ? -1 : 1} * innerHeight * 0.85); "ok"`);
      return "Scrolled. Call read to see the page.";
    case "back": {
      const before = await evalIn(id, "location.href").catch(() => "");
      await evalIn(id, "history.back(); 'ok'");
      await settle(id, before);
      return `Went back. ${await where(id)}`;
    }
    case "screenshot": {
      const image = String(await call("browser_shot", { id }));
      return { image, note: `Picture of the page. ${await where(id)}` };
    }
  }
  return `Unknown action ${c.op}.`;
}

export function usePanelDriver() {
  useEffect(() => {
    if (!hasNativeBrowser()) return;
    let stop = false;
    (async () => {
      while (!stop) {
        let next;
        try { next = (await api.panelNext()).call; } catch { await sleep(3000); continue; }
        if (!next || stop) continue;
        const id = agentTabId(next.sessionId);
        patchTab(id, { driving: true });
        try {
          const out = await runCall(next);
          await api.panelResult(next.callId, true, out).catch(() => {});
        } catch (e) {
          await api.panelResult(next.callId, false, e instanceof Error ? e.message : String(e)).catch(() => {});
        } finally {
          patchTab(id, { driving: false });
        }
      }
    })();
    return () => { stop = true; };
  }, []);
}

const OPEN_CMD = /^(?:open|xdg-open)\s+["']?([^"'\s]+)["']?\s*$/i;

export function agentVisit(items: ThreadItem[] | undefined): { id: string; url: string; ts: number } | null {
  if (!items) return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind !== "tool") continue;
    if (/navigate/i.test(it.title) && /^https?:\/\//i.test(it.detail) && !/^panel/i.test(it.title)) return { id: it.id, url: it.detail, ts: it.ts };
    const m = it.toolKind === "execute" ? OPEN_CMD.exec(it.title.trim()) : null;
    if (m && (/^https?:\/\//i.test(m[1]!) || /^\/.*\.html?$/i.test(m[1]!))) return { id: it.id, url: m[1]!, ts: it.ts };
  }
  return null;
}

function Favicon({ tab }: { tab: Tab }) {
  const [bad, setBad] = useState(false);
  let src = "";
  try { const u = new URL(tab.url); if (/^https?:$/.test(u.protocol) && !/^(localhost|127\.0\.0\.1)$/.test(u.hostname)) src = `${u.origin}/favicon.ico`; } catch {  }
  const letter = nameOf(tab).replace(/^www\./, "").charAt(0).toUpperCase() || "+";
  return src && !bad ? <img src={src} alt="" onError={() => setBad(true)} /> : <span className="nbt-l">{letter}</span>;
}

export function NativeBrowser({ id }: { id: string }) {
  const s = useStore();
  const { tabs, active } = useTabs();
  const [typed, setTyped] = useState("");
  const [err, setErr] = useState("");
  const [size, setSize] = useState<(typeof SIZES)[number]["id"]>("fit");
  const [opened, setOpened] = useState<Set<string>>(() => new Set());
  const [desk, setDesk] = useState<Set<string>>(() => new Set());
  const view = useRef<HTMLDivElement>(null);
  const urlBox = useRef<HTMLInputElement>(null);
  const last = useRef("");
  const opening = useRef(0);
  const tab = tabs.find((t) => t.id === active) ?? null;
  const meta = s.sessions.find((m) => m.id === id);
  const visit = agentVisit(s.thread(id)?.items);
  const seenVisit = useRef<string | null | undefined>(undefined);
  const setActive = (a: string | null) => update((st) => ({ ...st, active: a }));

  useEffect(() => { if (document.activeElement !== urlBox.current) setTyped(tab?.url ?? ""); }, [tab?.id, tab?.url]);
  const known = s.sessions.length ? s.sessions.map((m) => m.id).join(",") : "";
  useEffect(() => {
    if (!known) return;
    const live = new Set(known.split(","));
    for (const t of state.tabs) if (t.thread && !live.has(t.thread)) close(t);
  }, [known]);
  useEffect(() => () => { void call("browser_hide_all").catch(() => {}); }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.metaKey && e.key.toLowerCase() === "l") { e.preventDefault(); urlBox.current?.focus(); urlBox.current?.select(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const bounds = (): Bounds | null => {
    const node = view.current;
    if (!node || document.body.classList.contains("resizing")) return null;
    const r = node.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) return null;
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!top || !node.contains(top)) return null;
    const want = SIZES.find((x) => x.id === size && "w" in x) as { w: number } | undefined;
    const w = want ? Math.min(want.w, r.width) : r.width;
    return { x: Math.round(r.left + (r.width - w) / 2), y: Math.round(r.top), w: Math.round(w), h: Math.round(r.height) };
  };

  const open = async (t: Tab) => {
    const b = bounds();
    if (!b || !t.url || (opening.current && Date.now() - opening.current < 8000)) return;
    opening.current = Date.now();
    try {
      await call("browser_open", { id: t.id, url: t.url, bounds: b });
      setOpened((o) => new Set(o).add(t.id));
      last.current = `${t.id}:${JSON.stringify(b)}`;
      setErr("");
    } catch (e) { setErr(String(e)); }
    finally { opening.current = 0; }
  };

  useEffect(() => {
    let stop = false;
    const tick = () => {
      if (stop) return;
      const b = tab?.url ? bounds() : null;
      const key = tab ? `${tab.id}:${JSON.stringify(b)}` : "none";
      if (key === last.current) return;
      if (tab && b && !opened.has(tab.id)) { void open(tab); return; }
      last.current = key;
      void call("browser_place", { id: tab?.id ?? "none", bounds: b }).catch(() => {});
    };
    tick();
    const t = setInterval(tick, 250);
    window.addEventListener("resize", tick);
    return () => { stop = true; clearInterval(t); window.removeEventListener("resize", tick); };
  }, [tab?.id, !!tab?.url, opened, size]);


  const addTab = (url: string, agent = false) => {
    const t: Tab = { id: newId(), url, ...(agent ? { agent: true } : {}) };
    update((st) => ({ tabs: [...st.tabs, t], active: t.id }));
    return t;
  };

  const navigate = async (raw: string, fresh = false) => {
    let url: string | null;
    try { url = await resolve(raw); } catch (e) { setErr(e instanceof Error ? e.message : "Could not open that."); return; }
    if (!url) return;
    urlBox.current?.blur();
    if (!tab || fresh) { addTab(url); return; }
    patchTab(tab.id, { url });
    setErr("");
    try {
      if (!(await call("browser_navigate", { id: tab.id, url }))) setOpened((o) => { const n = new Set(o); n.delete(tab.id); return n; });
    } catch (e) { setErr(String(e)); }
  };

  useEffect(() => {
    const first = seenVisit.current === undefined;
    if (!first && (!visit || visit.id === seenVisit.current)) return;
    seenVisit.current = visit?.id ?? null;
    if (!visit) return;
    void (async () => {
      const url = await resolve(visit.url).catch(() => null);
      if (!url || (first && state.tabs.some((t) => t.url === url))) return;
      const mine = state.tabs.find((t) => t.agent && !t.thread);
      if (mine) {
        patchTab(mine.id, { url });
        setActive(mine.id);
        void call("browser_navigate", { id: mine.id, url }).catch(() => {});
      } else addTab(url, true);
    })();
  }, [visit?.id]);

  const close = (t: Tab) => {
    void call("browser_close", { id: t.id }).catch(() => {});
    setOpened((o) => { const n = new Set(o); n.delete(t.id); return n; });
    update((st) => {
      const rest = st.tabs.filter((x) => x.id !== t.id);
      const at = st.tabs.findIndex((x) => x.id === t.id);
      return { tabs: rest, active: st.active === t.id ? rest[Math.min(at, rest.length - 1)]?.id ?? null : st.active };
    });
  };

  const go = (action: "back" | "forward" | "reload") => { if (tab && opened.has(tab.id)) void call("browser_go", { id: tab.id, action }).catch(() => {}); };
  const setPanel = (on: boolean) => api.threadPanel(id, on).then(() => { s.reload(); s.toast(on ? "This thread's agent can use this browser from its next message." : "The agent can no longer use this browser."); }, (e) => s.toast(e instanceof Error ? e.message : "Could not change it."));
  const driving = tab?.driving;
  const isTask = !!meta?.task && meta.task.kind !== "handoff";

  return (
    <div className="brw nbw">
      <div className="brw-bar">
        <button className="iconbtn" title="Back" aria-label="Back" disabled={!tab?.url} onClick={() => go("back")}><Icon.chevron className="nb-back" /></button>
        <button className="iconbtn" title="Forward" aria-label="Forward" disabled={!tab?.url} onClick={() => go("forward")}><Icon.chevron className="nb-fwd" /></button>
        <button className="iconbtn" title="Reload" aria-label="Reload" onClick={() => go("reload")}><Icon.retry /></button>
        <input ref={urlBox} className="brw-url" value={typed} placeholder="Search or type an address  ⌘L" spellCheck={false} autoCapitalize="off" autoCorrect="off"
          onChange={(e) => setTyped(e.target.value)} onFocus={(e) => e.target.select()} onBlur={() => setTyped(tab?.url ?? "")}
          onKeyDown={(e) => { if (e.key === "Enter") void navigate(typed, e.metaKey); if (e.key === "Escape") { setTyped(tab?.url ?? ""); e.currentTarget.blur(); } }} />
        <div className="brw-sizes">{SIZES.map((x) => <button key={x.id} className={size === x.id ? "on" : ""} onClick={() => setSize(x.id)}>{x.label}</button>)}</div>
        {tab && (
          <button className={"iconbtn" + (desk.has(tab.id) ? " on" : "")} aria-pressed={desk.has(tab.id)} title={desk.has(tab.id) ? "Showing the desktop site. Click for the phone site." : "Showing the phone site. Click for the desktop site."} aria-label="Desktop site"
            onClick={() => {
              const on = !desk.has(tab.id);
              call("browser_desktop", { id: tab.id, on }).then(() => setDesk((prev) => { const n = new Set(prev); if (on) n.add(tab.id); else n.delete(tab.id); return n; }), (e) => s.toast(String(e)));
            }}><Icon.monitor /></button>
        )}
        {tab?.url && <button className="iconbtn" title="Open in your browser" aria-label="Open in your browser" onClick={() => window.open(tab.url, "_blank")}><Icon.ext /></button>}
      </div>
      <div className={"nb-load" + (tab?.loading || driving ? " on" : "")} />
      {!isTask && meta && (
        <div className={"nb-agent" + (meta.panelOn ? " on" : "") + (driving ? " busy" : "")}>
          <Icon.bot />
          <b>Agent access</b>
          <span title="When on, this thread's agent can open pages, click and type in this browser. It is signed in wherever you are.">{driving ? "Browsing now" : meta.panelOn ? "Can browse here as you" : "Off"}</span>
          <button role="switch" aria-checked={!!meta.panelOn} aria-label="Agent access to this browser" className={"toggle sm" + (meta.panelOn ? " on" : "")} onClick={() => void setPanel(!meta.panelOn)}><i /></button>
        </div>
      )}
      {err && <div className="notice" style={{ padding: "8px 12px" }}>{err}</div>}
      <div className="nbw-body">
        <nav className="nbt" aria-label="Browser tabs">
          {tabs.map((t) => (
            <div key={t.id} className={"nbt-i" + (t.id === active ? " on" : "") + (t.driving ? " driving" : "")} title={`${nameOf(t)}${t.url ? "\n" + t.url : ""}${t.thread ? "\nUsed by the agent of " + t.thread : ""}`}>
              <button className="nbt-b" onClick={() => setActive(t.id)} onAuxClick={(e) => { if (e.button === 1) close(t); }} aria-label={nameOf(t)}>
                <Favicon tab={t} />
                {t.loading && <i className="nbt-spin" />}
                {t.agent && <b className="nbt-ag" />}
              </button>
              <button className="nbt-x" aria-label={`Close ${nameOf(t)}`} onClick={() => close(t)}><Icon.x /></button>
            </div>
          ))}
          <button className="nbt-add" title="New tab" aria-label="New tab" onClick={() => { addTab(""); setTimeout(() => urlBox.current?.focus(), 0); }}><Icon.plus /></button>
        </nav>
        <div className="brw-view nbw-view" ref={view}>
          {(!tab || !tab.url) && (
            <div className="nb-start">
              <h4>{tab ? "New tab" : "Browser"}</h4>
              <p>A real browser in this panel: your sign-ins stay, every site opens. Type an address or a search above.</p>
              {tabs.filter((t) => t.url).length > 0 && (
                <div className="nb-links">
                  <span>Open tabs</span>
                  {tabs.filter((t) => t.url).slice(-6).map((t) => <button key={t.id} onClick={() => setActive(t.id)}>{nameOf(t)} <em>{host(t.url)}</em></button>)}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
