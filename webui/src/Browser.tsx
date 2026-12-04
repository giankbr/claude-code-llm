import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { McpServer, ThreadItem } from "./api";
import { Icon } from "./icons";
import { useStore } from "./store";
import { hasNativeBrowser, NativeBrowser } from "./NativeBrowser";

type Port = { port: number; command: string; cwd?: string; here?: boolean };
const KEY = "podyum.preview.";
const SIZES = [{ id: "fit", label: "Fit" }, { id: "phone", label: "Phone", w: 390 }, { id: "tablet", label: "Tablet", w: 820 }] as const;

export const hasBrowserMcp = (list: McpServer[] | undefined) => !!list?.some((m) => m.enabled && m.args.some((a) => a.includes("@playwright/mcp")));
export type BrowserMode = "off" | "auto" | "always";
export const BROWSER_MODES: { id: BrowserMode; label: string; hint: string }[] = [
  { id: "off", label: "Off", hint: "Agents get no browser." },
  { id: "auto", label: "When needed", hint: "A thread gets the browser once a message names a website, a link, cloning or research. Other threads skip it and its tokens." },
  { id: "always", label: "Always", hint: "Every thread gets the browser. Its tools add tokens to each message." },
];

export function useBrowserMode() {
  const s = useStore();
  const own = hasBrowserMcp(s.settings?.mcpServers);
  const mode: BrowserMode = s.settings?.browser ?? "auto";
  const set = async (m: BrowserMode) => {
    try { await s.saveSettings({ browser: m }); } catch (e) { s.toast(e instanceof Error ? e.message : "Could not save."); }
  };
  return { own, mode, set, on: own || mode !== "off" };
}

type Target = { port: number } | { url: string } | { path: string };

const label = (t: Target, path: string) => "port" in t ? `localhost:${t.port}${path === "/" ? "" : path}` : "url" in t ? t.url.replace(/\/$/, "") + (path === "/" ? "" : path) : t.path;

export function parseAddress(raw: string): Target | null {
  const v = raw.trim();
  if (!v) return null;
  if (/^(\/|~|file:\/\/)/.test(v)) return { path: v };
  const m = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)?:(\d{2,5})(\/.*)?$/.exec(v) ?? /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)$/.exec(v);
  if (m) return m[1] ? { url: `http://localhost:${m[1]}${m[2] ?? ""}` } : { url: "http://localhost/" };
  if (/^\d{2,5}$/.test(v)) return { url: `http://localhost:${v}` };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v) || /^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(v)) return { url: v };
  return null;
}

function agentVisit(items: ThreadItem[] | undefined): { id: string; url: string; ts: number } | null {
  if (!items) return null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === "tool" && /navigate/i.test(it.title) && /^https?:\/\//i.test(it.detail)) return { id: it.id, url: it.detail, ts: it.ts };
  }
  return null;
}

export function Browser({ id }: { id: string }) {
  return hasNativeBrowser() ? <NativeBrowser id={id} /> : <FrameBrowser id={id} />;
}

function FrameBrowser({ id }: { id: string }) {
  const mcp = useBrowserMode();
  const s = useStore();
  const visit = agentVisit(s.thread(id)?.items);
  const seen = useRef<string | null | undefined>(undefined);
  const stored = (() => { try { const v = JSON.parse(localStorage.getItem(KEY + id) || "null"); return v && typeof v === "object" && ("port" in v || "url" in v || "path" in v) ? v as Target & { at?: number } : null; } catch { return null; } })();
  const saved: Target | null = stored && !(visit && visit.ts > (stored.at ?? 0)) ? (({ at: _at, ...t }) => t as Target)(stored) : null;
  const [ports, setPorts] = useState<Port[] | null>(null);
  const [target, setTarget] = useState<Target | null>(saved);
  const [typed, setTyped] = useState(saved ? label(saved, "/") : "");
  const [src, setSrc] = useState("");
  const [size, setSize] = useState<(typeof SIZES)[number]["id"]>("fit");
  const [nonce, setNonce] = useState(0);
  const [err, setErr] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    if (seen.current === undefined) {
      seen.current = visit?.id ?? null;
      if (!visit || saved) return;
    } else if (!visit || visit.id === seen.current) return;
    seen.current = visit.id;
    setTarget({ url: visit.url }); setTyped(visit.url); setNonce((n) => n + 1);
  }, [visit?.id]);

  const scan = () => api.previewPorts(id).then((r) => {
    setPorts(r.ports);
    setTarget((cur) => { if (cur) return cur; const p = r.ports.find((x) => x.here); return p ? { port: p.port } : null; });
  }).catch(() => setPorts([]));
  useEffect(() => { void scan(); }, [id]);

  useEffect(() => {
    if (!target) { setSrc(""); return; }
    setErr("");
    api.preview(target).then((r) => {
      setSrc(r.url.replace(/\/$/, "") + r.path);
      if ("port" in target) setTyped(label(target, "/"));
      localStorage.setItem(KEY + id, JSON.stringify({ ...target, at: Date.now() }));
    }).catch((e) => { setSrc(""); setErr(e instanceof Error ? e.message : "Could not open that."); });
  }, [target, id]);

  const go = (raw: string) => {
    const t = parseAddress(raw);
    if (!t) { setErr("Type an address, a port like :5173, or a file path like ~/site/index.html."); return; }
    setTarget(t); setNonce((n) => n + 1);
  };
  const width = SIZES.find((x) => x.id === size && "w" in x) as { w: number } | undefined;
  const outside = !target ? "" : "port" in target ? `http://localhost:${target.port}/` : "url" in target ? (/^[a-z][a-z0-9+.-]*:\/\//i.test(target.url) ? target.url : "https://" + target.url) : src;

  return (
    <div className="brw">
      <div className="brw-bar">
        <button className="iconbtn" title="Reload" aria-label="Reload" onClick={() => { setNonce((n) => n + 1); void scan(); }}><Icon.retry /></button>
        <input className="brw-url" value={typed} placeholder="localhost:5173, example.com or ~/site/index.html" spellCheck={false}
          onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") go(typed); }} />
        <div className="brw-sizes">{SIZES.map((x) => <button key={x.id} className={size === x.id ? "on" : ""} onClick={() => setSize(x.id)}>{x.label}</button>)}</div>
        {outside && <button className="iconbtn" title="Open in your browser" aria-label="Open in your browser" onClick={() => window.open(outside, "_blank")}><Icon.ext /></button>}
      </div>
      {ports && ports.length > 0 && (
        <div className="brw-ports">
          {ports.slice(0, 8).map((p) => (
            <button key={p.port} className={(target && "port" in target && p.port === target.port ? "on " : "") + (p.here ? "here" : "")} title={`${p.command}${p.cwd ? " in " + p.cwd : ""}`} onClick={() => { setTarget({ port: p.port }); setTyped(`localhost:${p.port}`); setNonce((n) => n + 1); }}>
              :{p.port} <span>{p.command}</span>
            </button>
          ))}
        </div>
      )}
      {err && <div className="notice" style={{ padding: "8px 12px" }}>{err}</div>}
      <div className="brw-view">
        {src ? (
          <iframe key={nonce} ref={frame} title="Preview" src={src} style={width ? { width: width.w, maxWidth: "100%" } : undefined} />
        ) : (
          <div className="brw-empty">
            <Icon.monitor />
            <p>{ports === null ? "Looking for running servers…" : ports.some((p) => p.here) ? "Pick a server above." : "No dev server runs in this folder yet. Type an address or a file path above, or start a server and press reload."}</p>
            {mcp.on ? <p className="brw-note">{mcp.mode === "auto" && !mcp.own ? "Agents get a browser when a message is about a website. Pages they open show up here." : "Agents have a browser too. Pages they open show up here."}</p> : <button className="pill" onClick={() => void mcp.set("auto")}>Give agents a browser when needed</button>}
          </div>
        )}
      </div>
    </div>
  );
}
