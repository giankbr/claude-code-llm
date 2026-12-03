import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { Commit, GitStatus, PrDetails, TreeEntry } from "./api";
import { useStore } from "./store";
import { Icon } from "./ui";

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
    const t = window.setInterval(() => ref.current(), ms);
    return () => window.clearInterval(t);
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

function Changes({ id, busy }: { id: string; busy: boolean }) {
  const toast = useStore().toast;
  const [st, setSt] = useState<GitStatus | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [diff, setDiff] = useState<string>("");
  const [msg, setMsg] = useState("");
  const [working, setWorking] = useState(false);

  usePoll(() => { api.gitStatus(id).then(setSt).catch(() => setSt(null)); }, 2500, true);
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
        <Icon.branch /><span>{st.branch ?? "detached"}</span>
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

function Files({ id }: { id: string }) {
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

const CHECK = { pass: "var(--success)", fail: "var(--destructive)", pending: "var(--warning)", skipped: "var(--mfg)" } as const;

function History({ id }: { id: string }) {
  const [commits, setCommits] = useState<Commit[] | null>(null);
  const [pr, setPr] = useState<PrDetails | null>(null);
  usePoll(() => { api.gitLog(id).then((r) => setCommits(r.commits)).catch(() => setCommits([])); api.gitPr(id).then(setPr).catch(() => setPr({ pr: null })); }, 15000, true);
  if (!commits) return <div className="notice" style={{ padding: 14 }}>Loading…</div>;
  return (
    <div style={{ overflow: "auto", height: "100%", padding: 8 }}>
      {pr?.pr && (
        <a href={pr.pr.url} target="_blank" rel="noreferrer" style={{ display: "block", textDecoration: "none", border: "1px solid var(--border)", borderRadius: 9, padding: 11, marginBottom: 10, background: "var(--card)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
            <Icon.ext /><span>#{pr.pr.number}</span><span style={{ color: "var(--mfg)", textTransform: "capitalize" }}>{pr.pr.draft ? "draft" : pr.pr.state}</span>
          </div>
          <div style={{ fontSize: 13, margin: "6px 0", color: "var(--fg)" }}>{pr.pr.title}</div>
          {pr.pr.checks.length > 0 && <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            {pr.pr.checks.map((c) => <span key={c.name} style={{ fontSize: 11, color: CHECK[c.status] }} title={c.name}>● {c.name}</span>)}
          </div>}
        </a>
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

export function DetailsPanel({ id, busy, onClose }: { id: string; busy: boolean; onClose: () => void }) {
  const [tab, setTab] = useState<"changes" | "files" | "history">("changes");
  return (
    <aside style={{ borderLeft: "1px solid var(--border)", display: "flex", flexDirection: "column", minHeight: 0, background: "var(--bg)" }}>
      <div className="tabbar" style={{ gap: 2 }}>
        <button className={"tab" + (tab === "changes" ? " sel" : "")} onClick={() => setTab("changes")}><Icon.branch /><span className="nm">Changes</span></button>
        <button className={"tab" + (tab === "files" ? " sel" : "")} onClick={() => setTab("files")}><Icon.folder /><span className="nm">Files</span></button>
        <button className={"tab" + (tab === "history" ? " sel" : "")} onClick={() => setTab("history")}><Icon.history /><span className="nm">History</span></button>
        <div className="grow" />
        <button className="iconbtn" onClick={onClose}><Icon.x /></button>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        {tab === "changes" ? <Changes id={id} busy={busy} /> : tab === "files" ? <Files id={id} /> : <History id={id} />}
      </div>
    </aside>
  );
}
