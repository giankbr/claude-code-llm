import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { McpServer } from "./api";
import { Icon } from "./icons";
import { useStore } from "./store";

type Port = { port: number; command: string; cwd?: string; here?: boolean };
const KEY = "podyum.preview.";
const SIZES = [{ id: "fit", label: "Fit" }, { id: "phone", label: "Phone", w: 390 }, { id: "tablet", label: "Tablet", w: 820 }] as const;

export const BROWSER_MCP: McpServer = { id: "browser", name: "Browser for agents", enabled: true, command: "npx", args: ["-y", "@playwright/mcp@latest", "--headless", "--isolated"], env: {} };
export const hasBrowserMcp = (list: McpServer[] | undefined) => !!list?.some((m) => m.enabled && m.args.some((a) => a.includes("@playwright/mcp")));

export function useBrowserMcp() {
  const s = useStore();
  const on = hasBrowserMcp(s.settings?.mcpServers);
  const add = async () => {
    const list = s.settings?.mcpServers ?? [];
    const off = list.find((m) => m.args.some((a) => a.includes("@playwright/mcp")));
    try {
      await s.saveServers(off ? list.map((m) => m === off ? { ...m, enabled: true } : m) : [...list, BROWSER_MCP]);
      s.toast("Agents get a browser in new and woken threads. They can open, click and screenshot pages.");
    } catch (e) { s.toast(e instanceof Error ? e.message : "Could not add the browser."); }
  };
  return { on, add };
}

export function Browser({ id }: { id: string }) {
  const mcp = useBrowserMcp();
  const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY + id) || "null") as { port: number; path: string } | null; } catch { return null; } })();
  const [ports, setPorts] = useState<Port[] | null>(null);
  const [port, setPort] = useState<number | null>(saved?.port ?? null);
  const [path, setPath] = useState(saved?.path ?? "/");
  const [typed, setTyped] = useState(saved ? `localhost:${saved.port}${saved.path}` : "");
  const [base, setBase] = useState<string | null>(null);
  const [size, setSize] = useState<(typeof SIZES)[number]["id"]>("fit");
  const [nonce, setNonce] = useState(0);
  const [err, setErr] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);

  const scan = () => api.previewPorts(id).then((r) => {
    setPorts(r.ports);
    setPort((cur) => cur ?? r.ports.find((p) => p.here)?.port ?? null);
  }).catch(() => setPorts([]));
  useEffect(() => { void scan(); }, [id]);

  useEffect(() => {
    if (!port) { setBase(null); return; }
    setErr("");
    api.preview(port).then((r) => setBase(r.url)).catch((e) => { setBase(null); setErr(e instanceof Error ? e.message : "Could not open that port."); });
    setTyped(`localhost:${port}${path}`);
    localStorage.setItem(KEY + id, JSON.stringify({ port, path }));
  }, [port, path, id]);

  const go = (raw: string) => {
    const m = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)?:?(\d{2,5})(\/.*)?$/.exec(raw.trim());
    if (!m) { setErr("Type a local address, like localhost:5173 or :3000/login."); return; }
    setPort(Number(m[1])); setPath(m[2] || "/"); setNonce((n) => n + 1);
  };
  const width = SIZES.find((x) => x.id === size && "w" in x) as { w: number } | undefined;
  const src = base ? base.replace(/\/$/, "") + path : "";

  return (
    <div className="brw">
      <div className="brw-bar">
        <button className="iconbtn" title="Reload" aria-label="Reload" onClick={() => { setNonce((n) => n + 1); void scan(); }}><Icon.retry /></button>
        <input className="brw-url" value={typed} placeholder="localhost:5173" spellCheck={false}
          onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") go(typed); }} />
        <div className="brw-sizes">{SIZES.map((x) => <button key={x.id} className={size === x.id ? "on" : ""} onClick={() => setSize(x.id)}>{x.label}</button>)}</div>
        {port && <button className="iconbtn" title="Open in your browser" aria-label="Open in your browser" onClick={() => window.open(`http://localhost:${port}${path}`, "_blank")}><Icon.ext /></button>}
      </div>
      {ports && ports.length > 0 && (
        <div className="brw-ports">
          {ports.slice(0, 8).map((p) => (
            <button key={p.port} className={(p.port === port ? "on " : "") + (p.here ? "here" : "")} title={`${p.command}${p.cwd ? " in " + p.cwd : ""}`} onClick={() => { setPort(p.port); setPath("/"); setNonce((n) => n + 1); }}>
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
            <p>{ports === null ? "Looking for running servers…" : ports.some((p) => p.here) ? "Pick a server above." : "No dev server runs in this folder yet. Start one in the terminal or ask the agent to, then press reload."}</p>
            {mcp.on ? <p className="brw-note">Agents have a browser too: they can open, click and screenshot pages.</p> : <button className="pill" onClick={() => void mcp.add()}>Give agents a browser too</button>}
          </div>
        )}
      </div>
    </div>
  );
}
