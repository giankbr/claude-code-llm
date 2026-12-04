import { Browser } from "./Browser";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { Branches, Checkpoint, Commit, GitStatus, PrDetails, TreeEntry } from "./api";
import { useStore } from "./store";
import { Icon, useOutside } from "./ui";

function rel(ts: number) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return Math.floor(s / 86400) + "d";
}

function usePoll(fn: () => void, ms: number, on: boolean) {
  const ref = useRef(fn); ref.current = fn;
  useEffect(() => {
    if (!on) return;
    ref.current();
    const t = window.setInterval(() => { if (!document.hidden && document.hasFocus()) ref.current(); }, ms);
    const back = () => { if (!document.hidden) ref.current(); };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => { window.clearInterval(t); document.removeEventListener("visibilitychange", back); window.removeEventListener("focus", back); };
  }, [ms, on]);
}

function DiffView({ diff }: { diff: string }) {
  return (
    <pre style={{ margin: 0, padding: "8px 0", font: "12px/1.55 var(--fmono)", overflow: "auto" }}>
      {diff.split("\n").map((ln, i) => {
        const c = ln[0];
        const bg = c === "+" && !ln.startsWith("+++") ? "var(--diff-added-bg, rgba(105,211,144,.11))"
          : c === "-" && !ln.startsWith("---") ? "var(--diff-removed-bg, rgba(239,68,68,.13))"
          : ln.startsWith("@@") ? "rgba(122,162,247,.1)" : "transparent";
        const fg = c === "+" && !ln.startsWith("+++") ? "var(--diff-added)"
          : c === "-" && !ln.startsWith("---") ? "var(--diff-removed)"
          : ln.startsWith("@@") ? "var(--primary)" : "var(--fg2)";
        return <div key={i} style={{ background: bg, color: fg, padding: "0 12px", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{ln || " "}</div>;
      })}
    </pre>
  );
}

function BranchSwitcher({ id, current, disabled }: { id: string; current?: string; disabled?: boolean }) {
  const toast = useStore().toast;
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<Branches | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useOutside(() => setOpen(false));
  const toggle = () => {
    const next = !open; setOpen(next);
    if (next) api.branches(id).then(setData).catch(() => setData(null));
  };
  const go = async (name: string) => {
    setOpen(false); setBusy(true);
    try { const r = await api.switchBranch(id, name); toast(r.message); } finally { setBusy(false); }
  };
  return (
    <span ref={ref as React.RefObject<HTMLSpanElement>} style={{ position: "relative", display: "inline-flex" }}>
      <button className="pill" disabled={busy || disabled} onClick={toggle} title="Switch branch" style={{ gap: 6 }}>
        <Icon.branch /><span>{current ?? "detached"}</span><Icon.chevron className={open ? "flip" : ""} style={{ width: 11, height: 11 }} />
      </button>
      {open && (
        <div className="menu" style={{ top: "calc(100% + 6px)", left: 0, minWidth: 190, maxHeight: 260, overflow: "auto" }}>
          {(data?.branches ?? []).length === 0 && <div className="notice" style={{ padding: 8, fontSize: 12 }}>No branches.</div>}
          {(data?.branches ?? []).map((b) => (
            <button key={b.name} className={b.current ? "on" : ""} onClick={() => !b.current && go(b.name)} disabled={b.current}>
              <Icon.branch /><span style={{ flex: 1, fontFamily: "var(--fmono)", fontSize: 12.5 }}>{b.name}</span>
              {(b.ahead || b.behind) ? <span className="sub" style={{ fontFamily: "var(--fmono)" }}>{b.ahead ? "↑" + b.ahead : ""}{b.behind ? "↓" + b.behind : ""}</span> : null}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

function Changes({ id, busy }: { id: string; busy: boolean }) {
  const toast = useStore().toast;
  const [st, setSt] = useState<GitStatus | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [diff, setDiff] = useState<string>("");
  const [msg, setMsg] = useState("");
  const [working, setWorking] = useState(false);

  usePoll(() => { api.gitStatus(id).then(setSt).catch(() => setSt(null)); }, 4000, true);
  useEffect(() => { setSel(null); setDiff(""); }, [id]);
  const openFile = (path: string) => { setSel(path); setDiff(""); api.gitDiff(id, path).then((r) => setDiff(r.diff)).catch(() => setDiff("(could not load diff)")); };

  const act = async (action: string) => {
    setWorking(true);
    try {
      const r = await api.gitAction(id, action, msg || undefined);
      const last = r.steps[r.steps.length - 1];
      if (last) toast(r.steps.map((s) => s.message).join(" · "));
      if (r.ok && action.includes("commit")) setMsg("");
    } finally { setWorking(false); }
  };

  if (!st) return <div className="notice" style={{ padding: 14 }}>Loading…</div>;
  if (!st.isRepo) return <div className="notice" style={{ padding: 14 }}>This folder is not a git repository.</div>;
  if (sel) return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, height: "100%" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", borderBottom: "1px solid var(--border)" }}>
        <button className="iconbtn" onClick={() => setSel(null)}><Icon.chevron className="flip" /></button>
        <span style={{ fontFamily: "var(--fmono)", fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{sel}</span>
      </div>
      {diff ? <DiffView diff={diff} /> : <div className="notice" style={{ padding: 14 }}>No changes to show.</div>}
    </div>
  );
  return (
    <div style={{ display: "flex", flexDirection: "column", minHeight: 0, height: "100%" }}>
      <div style={{ padding: "8px 12px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
        <BranchSwitcher id={id} current={st.branch} disabled={busy} />
        {!!(st.added || st.removed) && <span style={{ marginLeft: "auto", fontFamily: "var(--fmono)" }}><span style={{ color: "var(--diff-added)" }}>+{st.added}</span> <span style={{ color: "var(--diff-removed)" }}>-{st.removed}</span></span>}
      </div>
      <div style={{ flex: 1, overflow: "auto", padding: 6 }}>
        {st.files.length === 0 && <div className="notice" style={{ padding: 10 }}>No uncommitted changes.</div>}
        {st.files.map((f) => (
          <button key={f.path} className="trow" onClick={() => openFile(f.path)} title={f.path}>
            <span className="mark" style={{ color: f.status === "deleted" ? "var(--diff-removed)" : f.status === "untracked" ? "var(--mfg)" : "var(--diff-added)" }}><Icon.file /></span>
            <span className="nm" style={{ fontFamily: "var(--fmono)", fontSize: 12.5, direction: "rtl", textAlign: "left" }}>{f.path}</span>
            <span className="meta" style={{ fontFamily: "var(--fmono)" }}><span style={{ color: "var(--diff-added)" }}>+{f.added}</span> <span style={{ color: "var(--diff-removed)" }}>-{f.removed}</span></span>
          </button>
        ))}
      </div>
      {st.files.length > 0 && (
        <div style={{ borderTop: "1px solid var(--border)", padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <textarea value={msg} onChange={(e) => setMsg(e.target.value)} placeholder="Commit message" rows={2}
            style={{ border: "1px solid var(--border)", borderRadius: 8, background: "var(--box)", padding: "8px 10px", fontSize: 13, resize: "vertical" }} />
          <div style={{ display: "flex", gap: 8 }}>
            <button className="pill" style={{ background: "var(--muted)" }} disabled={working} onClick={() => act("commit")}>Commit</button>
            <button className="send" style={{ width: "auto", padding: "0 14px", fontSize: 13, flex: 1 }} disabled={working} onClick={() => act("commit_push")}>Commit & push</button>
          </div>
        </div>
      )}
      {busy && <div className="notice" style={{ padding: 8, fontSize: 11 }}>Agent is working…</div>}
    </div>
  );
}

export function Files({ id }: { id: string }) {
  const [open, setOpen] = useState<Record<string, TreeEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const load = useCallback((path?: string) => {
    api.tree(id, path).then((r) => setOpen((o) => ({ ...o, [path ?? ""]: r.entries }))).catch(() => {});
  }, [id]);
  useEffect(() => { setOpen({}); setExpanded(new Set()); load(); }, [id, load]);

  const toggle = (e: TreeEntry) => {
    if (e.kind === "file") { api.open(id, "vscode", e.path).catch(() => {}); return; }
    setExpanded((s) => { const n = new Set(s); if (n.has(e.path)) n.delete(e.path); else { n.add(e.path); if (!open[e.path]) load(e.path); } return n; });
  };
  const render = (key: string, depth: number): React.ReactNode => (open[key] ?? []).map((e) => (
    <div key={e.path}>
      <button className="trow" onClick={() => toggle(e)} style={{ paddingLeft: 8 + depth * 14, opacity: e.ignored ? .5 : 1 }}>
        <span className="mark">{e.kind === "dir" ? <Icon.folder /> : <Icon.file />}</span>
        <span className="nm" style={{ fontSize: 13 }}>{e.name}</span>
      </button>
      {e.kind === "dir" && expanded.has(e.path) && render(e.path, depth + 1)}
    </div>
  ));
  return <div style={{ overflow: "auto", padding: 6, height: "100%" }}>{render("", 0)}</div>;
}

function Checkpoints({ id, busy }: { id: string; busy: boolean }) {
  const toast = useStore().toast;
  const [list, setList] = useState<Checkpoint[] | null>(null);
  const [working, setWorking] = useState(false);
  usePoll(() => { api.checkpoints(id).then((r) => setList(r.checkpoints)).catch(() => setList([])); }, 10000, true);
  const restore = async (cp: Checkpoint) => {
    setWorking(true);
    try {
      const r = await api.restoreCheckpoint(id, cp.id);
      toast(r.ok ? `Restored: ${r.restored} changed, ${r.removed} removed` : r.message);
    } finally { setWorking(false); }
  };
  if (!list) return <div className="notice" style={{ padding: 14 }}>Loading…</div>;
  return (
    <div style={{ overflow: "auto", height: "100%", padding: 8 }}>
      {list.length === 0 && <div className="notice" style={{ padding: 10 }}>No checkpoints yet. One is saved before a turn edits files.</div>}
      {list.map((cp) => (
        <div key={cp.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: 8, borderBottom: "1px solid var(--border)" }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cp.label || `Turn ${cp.turn}`}</div>
            <div style={{ fontSize: 11.5, color: "var(--mfg)" }}>{rel(cp.ts)} · {cp.files} file{cp.files === 1 ? "" : "s"}</div>
          </div>
          <button className="pill" style={{ background: "var(--muted)" }} disabled={working || busy} onClick={() => restore(cp)}><Icon.retry /> Restore</button>
        </div>
      ))}
      {busy && <div className="notice" style={{ padding: 8, fontSize: 11 }}>Restore is paused while the agent works.</div>}
    </div>
  );
}

const CHECK = { pass: "var(--success)", fail: "var(--destructive)", pending: "var(--warning)", skipped: "var(--mfg)" } as const;

function History({ id }: { id: string }) {
  const store = useStore();
  const toast = store.toast;
  const meta = store.sessions.find((m) => m.id === id);
  const [watching, setWatching] = useState(false);
  const watch = async (on: boolean) => {
    setWatching(true);
    try { await api.watchPr(id, on); store.reload(); toast(on ? "Watching. The agent is told when a check fails or someone comments." : "Stopped watching."); }
    catch (e) { toast(e instanceof Error ? e.message : "Could not change the watch."); }
    finally { setWatching(false); }
  };
  const sendToAgent = async () => {
    const p = pr?.pr; if (!p) return;
    const failed = p.checks.filter((c) => c.status === "fail");
    const talk = (p.feedback ?? []).slice(-10);
    const parts = [`Pull request #${p.number} (${p.url}).`];
    if (failed.length) parts.push("Failed checks:\n" + failed.map((c) => `- ${c.name}${c.url ? ` (${c.url})` : ""}`).join("\n"));
    if (talk.length) parts.push("Comments and reviews:\n" + talk.map((t) => `- ${t.author}${t.state ? ` (${t.state})` : ""}: ${t.body || "(no text)"}`).join("\n"));
    parts.push("Fix what is valid, then commit and push to the same branch. Say briefly what you left as it is and why.");
    try { await api.prompt(id, parts.join("\n\n")); toast("Sent to the agent."); }
    catch (e) { toast(e instanceof Error ? e.message : "Could not send it."); }
  };
  const [commits, setCommits] = useState<Commit[] | null>(null);
  const [pr, setPr] = useState<PrDetails | null>(null);
  const [merging, setMerging] = useState(false);
  usePoll(() => { api.gitLog(id).then((r) => setCommits(r.commits)).catch(() => setCommits([])); api.gitPr(id).then(setPr).catch(() => setPr({ pr: null })); }, 60000, true);
  const merge = async (method: "squash" | "merge" | "rebase") => {
    setMerging(true);
    try { const r = await api.prMerge(id, method); toast(r.message); if (r.ok) api.gitPr(id).then(setPr).catch(() => {}); }
    finally { setMerging(false); }
  };
  if (!commits) return <div className="notice" style={{ padding: 14 }}>Loading…</div>;
  const p = pr?.pr;
  const canMerge = p && p.state === "open" && !p.draft;
  return (
    <div style={{ overflow: "auto", height: "100%", padding: 8 }}>
      {p && (
        <div style={{ border: "1px solid var(--border)", borderRadius: 9, padding: 11, marginBottom: 10, background: "var(--card)" }}>
          <a href={p.url} target="_blank" rel="noreferrer" style={{ textDecoration: "none", color: "inherit", display: "block" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
              <Icon.ext /><span>#{p.number}</span><span style={{ color: "var(--mfg)", textTransform: "capitalize" }}>{p.draft ? "draft" : p.state}</span>
            </div>
            <div style={{ fontSize: 13, margin: "6px 0", color: "var(--fg)" }}>{p.title}</div>
            {p.checks.length > 0 && <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              {p.checks.map((c) => <span key={c.name} style={{ fontSize: 11, color: CHECK[c.status] }} title={c.name}>● {c.name}</span>)}
            </div>}
          </a>
          {(p.feedback ?? []).length > 0 && (
            <div className="prtalk">
              {(p.feedback ?? []).slice(-6).map((t, i) => (
                <div key={i} className="prtalk-i">
                  <div className="prtalk-h"><b>{t.author}</b>{t.state && <span className={"prst " + t.state.replace(/ /g, "-")}>{t.state}</span>}<span className="sp" />{t.ts ? rel(t.ts) : ""}</div>
                  {t.body && <div className="prtalk-b">{t.body}</div>}
                </div>
              ))}
            </div>
          )}
          {p.state.toLowerCase() === "open" && (
            <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
              <button className="pill" style={{ background: "var(--muted)", flex: 1 }} disabled={!(p.checks.some((c) => c.status === "fail") || (p.feedback ?? []).length)} title="Give the failed checks and the comments to this thread's agent" onClick={sendToAgent}><Icon.chat /> Send to agent</button>
              <button className={"pill" + (meta?.prWatch ? " on" : "")} style={{ background: "var(--muted)", flex: 1 }} disabled={watching} title="Every two minutes, tell the agent about new failed checks and new comments" onClick={() => watch(!meta?.prWatch)}>{meta?.prWatch ? <><Icon.check /> Watching</> : <><Icon.eye /> Watch</>}</button>
            </div>
          )}
          {canMerge && (
            <div style={{ display: "flex", gap: 6, marginTop: 10 }}>
              <button className="send" style={{ width: "auto", padding: "0 12px", fontSize: 12.5, flex: 1 }} disabled={merging} onClick={() => merge("squash")}>
                <Icon.branch /> Squash &amp; merge
              </button>
              {(["merge", "rebase"] as const).map((m) => (
                <button key={m} className="pill" style={{ background: "var(--muted)", textTransform: "capitalize" }} disabled={merging} onClick={() => merge(m)}>{m}</button>
              ))}
            </div>
          )}
        </div>
      )}
      {commits.length === 0 && <div className="notice" style={{ padding: 10 }}>No commits.</div>}
      {commits.map((c) => (
        <div key={c.sha} style={{ display: "flex", gap: 10, padding: "8px 8px", borderBottom: "1px solid var(--border)" }}>
          <span style={{ fontFamily: "var(--fmono)", fontSize: 11.5, color: "var(--primary)", flex: "0 0 auto", marginTop: 1 }}>{c.short}</span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.subject}</div>
            <div style={{ fontSize: 11.5, color: "var(--mfg)" }}>{c.author} · {rel(c.ts)}
              {c.refs.map((r) => <span key={r} style={{ marginLeft: 6, fontFamily: "var(--fmono)", color: "var(--ic-folder)" }}>{r}</span>)}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

export type PanelTab = "changes" | "files" | "checkpoints" | "history" | "browser";

function Grip({ onResize }: { onResize: (w: number) => void }) {
  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");
    const move = (ev: PointerEvent) => onResize(window.innerWidth - ev.clientX);
    const up = () => { document.body.classList.remove("resizing"); el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", up); el.removeEventListener("pointercancel", up); };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  return <div className="dgrip" role="separator" aria-orientation="vertical" aria-label="Resize the panel" title="Drag to resize. Double-click to reset." onPointerDown={down} onDoubleClick={() => onResize(400)} />;
}

export function DetailsPanel({ id, busy, onClose, tab, onTab: setTab, width, onResize }: { id: string; busy: boolean; onClose: () => void; tab: PanelTab; onTab: (t: PanelTab) => void; width?: number; onResize?: (w: number) => void }) {
  return (
    <aside className="dpanel" style={{ borderLeft: "1px solid var(--border)", display: "flex", flexDirection: "column", minHeight: 0, background: "var(--bg)", position: "relative", ...(width ? { "--dpw": `${width}px` } as React.CSSProperties : {}) }}>
      {onResize && <Grip onResize={onResize} />}
      <div className="ptabs">
        <button className={"ptab" + (tab === "changes" ? " sel" : "")} title="Changes" aria-label="Changes" onClick={() => setTab("changes")}><Icon.branch /><span className="nm">Changes</span></button>
        <button className={"ptab" + (tab === "files" ? " sel" : "")} title="Files" aria-label="Files" onClick={() => setTab("files")}><Icon.folder /><span className="nm">Files</span></button>
        <button className={"ptab" + (tab === "checkpoints" ? " sel" : "")} title="Checkpoints" aria-label="Checkpoints" onClick={() => setTab("checkpoints")}><Icon.retry /><span className="nm">Checkpoints</span></button>
        <button className={"ptab" + (tab === "history" ? " sel" : "")} title="History" aria-label="History" onClick={() => setTab("history")}><Icon.history /><span className="nm">History</span></button>
        <button className={"ptab" + (tab === "browser" ? " sel" : "")} title="Browser" aria-label="Browser" onClick={() => setTab("browser")}><Icon.monitor /><span className="nm">Browser</span></button>
        <div className="grow" />
        <button className="iconbtn" onClick={onClose}><Icon.x /></button>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        {tab === "changes" ? <Changes id={id} busy={busy} /> : tab === "files" ? <Files id={id} /> : tab === "checkpoints" ? <Checkpoints id={id} busy={busy} /> : tab === "browser" ? <Browser id={id} /> : <History id={id} />}
      </div>
    </aside>
  );
}
