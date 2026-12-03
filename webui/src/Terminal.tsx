// A real terminal (xterm.js) bound to one PTY session, streamed over SSE.
// xterm and the fit addon are the browser builds the server vendors at /vendor.
import { useEffect, useRef } from "react";
import { api, uiPrefs } from "./api";
import { useStore } from "./store";

declare global {
  interface Window { Terminal?: any; FitAddon?: any; }
}

let loader: Promise<void> | null = null;
function loadXterm(): Promise<void> {
  if (loader) return loader;
  loader = new Promise<void>((resolve, reject) => {
    if (window.Terminal && window.FitAddon) return resolve();
    const css = document.createElement("link");
    css.rel = "stylesheet"; css.href = "/vendor/xterm.css";
    document.head.appendChild(css);
    const add = (src: string) => new Promise<void>((ok, no) => {
      const s = document.createElement("script"); s.src = src; s.onload = () => ok(); s.onerror = () => no(new Error("load " + src));
      document.head.appendChild(s);
    });
    add("/vendor/xterm.js").then(() => add("/vendor/addon-fit.js")).then(() => {
      if (!window.Terminal || !window.FitAddon) return reject(new Error("terminal library missing"));
      resolve();
    }).catch(reject);
  });
  return loader;
}

function theme() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string, f: string) => cs.getPropertyValue(n).trim() || f;
  return {
    background: v("--box2", "#0d0e0f"), foreground: v("--fg", "#e5e5e6"),
    cursor: v("--primary", "#5c8bff"), selectionBackground: "rgba(47,103,246,.35)",
  };
}

export function Terminal({ id, active }: { id: string; active: boolean }) {
  const mount = useRef<HTMLDivElement>(null);
  const state = useRef<{ term?: any; fit?: any; es?: EventSource; ro?: ResizeObserver }>({});
  const fontSize = uiPrefs(useStore().settings).termFontSize;
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  // A changed size applies to the running terminal, then the grid is refitted.
  useEffect(() => {
    const { term, fit } = state.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    try { fit?.fit(); } catch { /* not visible */ }
  }, [fontSize]);

  const prefs = uiPrefs(useStore().settings);
  const monoFont = prefs.monoFont + ":" + prefs.monoFontName;
  useEffect(() => {
    const { term, fit } = state.current;
    if (!term) return;
    term.options.fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--fmono").trim() || "monospace";
    try { fit?.fit(); } catch { /* not visible */ }
  }, [monoFont]);

  useEffect(() => {
    let dead = false;
    // xterm measures its cell grid once, so the mono faces must be loaded before it opens.
    const fonts = Promise.all([document.fonts.load('12.5px "Paper Mono"'), document.fonts.load('12.5px "Symbols Nerd Font Mono"', "")]).catch(() => {});
    Promise.all([loadXterm(), fonts]).then(() => {
      if (dead || !mount.current) return;
      const term = new window.Terminal({ fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--fmono").trim() || "monospace", fontSize: fontSizeRef.current, lineHeight: 1.1, cursorBlink: true, scrollback: 4000, theme: theme(), allowProposedApi: true });
      const fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(mount.current);
      term.onData((d: string) => api.ptySend(id, d).catch(() => {}));
      term.onResize(({ cols, rows }: { cols: number; rows: number }) => api.ptyResize(id, cols, rows).catch(() => {}));
      try { fit.fit(); } catch { /* not sized yet */ }
      const ro = new ResizeObserver(() => { try { fit.fit(); } catch { /* */ } });
      ro.observe(mount.current);
      state.current = { term, fit, ro };

      const es = new EventSource("/api/pty/stream?id=" + encodeURIComponent(id));
      state.current.es = es;
      es.addEventListener("screen", (e) => { try { const d = JSON.parse((e as MessageEvent).data); term.reset(); term.write(d.d || ""); fit.fit(); } catch { /* */ } });
      es.addEventListener("data", (e) => { try { const d = JSON.parse((e as MessageEvent).data); term.write(d.d || ""); } catch { /* */ } });
      es.addEventListener("exit", () => { term.write("\r\n\x1b[2m[process exited]\x1b[0m\r\n"); es.close(); });
      requestAnimationFrame(() => { try { fit.fit(); } catch { /* */ } });
    }).catch(() => { if (mount.current) mount.current.textContent = "The terminal library is not available."; });

    return () => {
      dead = true;
      const s = state.current;
      s.es?.close(); s.ro?.disconnect();
      try { s.term?.dispose(); } catch { /* */ }
      state.current = {};
    };
  }, [id]);

  // refit when this terminal becomes the visible tab
  useEffect(() => { if (active) requestAnimationFrame(() => { try { state.current.fit?.fit(); } catch { /* */ } }); }, [active]);

  // The fit addon measures the mount's parent and ignores that parent's padding,
  // so the padding lives on an outer box and the mount fills what is left.
  return (
    <div style={{ position: "absolute", inset: "8px 6px 10px 12px", display: active ? "block" : "none" }}>
      <div ref={mount} style={{ width: "100%", height: "100%" }} />
    </div>
  );
}
