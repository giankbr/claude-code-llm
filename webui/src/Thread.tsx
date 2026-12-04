import { memo, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import type { SessionMeta, ThreadItem, ToolContent } from "./api";
import { lineDiff } from "./linediff";
import type { ThreadData } from "./store";
import { Markdown } from "./md";
import { Icon } from "./icons";
import { AgentIcon } from "./agentIcons";
import { useStore } from "./store";
import { drafts } from "./Composer";
import { isPlanAsk, planOfBuild, stripPlanAsk } from "./plan";

const TOOL_ICON: Record<string, keyof typeof Icon> = { read: "file", edit: "edit", delete: "trash", move: "file", search: "search", execute: "terminal", think: "spark", fetch: "ext" };

type LineNote = { key: string; path: string; t: string; line: string; text: string };

function DiffBlock({ oldText, newText, path, notes, onNote }: { oldText: string; newText: string; path?: string; notes?: LineNote[]; onNote?: (n: LineNote | { key: string; remove: true }) => void }) {
  const d = useMemo(() => lineDiff(oldText, newText), [oldText, newText]);
  const [editing, setEditing] = useState<number | null>(null);
  const [val, setVal] = useState("");
  const keyOf = (i: number) => `${path}#${oldText.length}:${newText.length}:${i}`;
  return (
    <pre className={"ldiff" + (onNote ? " notable" : "")}>
      {d.lines.map((l, i) => {
        const k = keyOf(i);
        const note = notes?.find((n) => n.key === k);
        const can = !!onNote && l.t !== "@";
        return (
          <div key={i}>
            <div className={"dl " + (l.t === "+" ? "add" : l.t === "-" ? "del" : l.t === "@" ? "gap" : "") + (note ? " noted" : "")}>
              {can && <button className="dl-note" aria-label="Comment on this line" title="Comment on this line" onClick={() => { setEditing(i); setVal(note?.text ?? ""); }}><Icon.plus /></button>}
              {l.t === "@" ? l.s : `${l.t} ${l.s}` || " "}
            </div>
            {editing === i ? (
              <div className="dl-form">
                <textarea autoFocus value={val} placeholder="What should change here?" onChange={(e) => setVal(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") { e.preventDefault(); setEditing(null); }
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && val.trim()) { e.preventDefault(); onNote!({ key: k, path: path!, t: l.t, line: l.s, text: val.trim() }); setEditing(null); }
                  }} />
                <div className="dl-acts">
                  {note && <button className="pill" onClick={() => { onNote!({ key: k, remove: true }); setEditing(null); }}>Remove</button>}
                  <button className="pill" onClick={() => setEditing(null)}>Cancel</button>
                  <button className="pill primary" disabled={!val.trim()} onClick={() => { onNote!({ key: k, path: path!, t: l.t, line: l.s, text: val.trim() }); setEditing(null); }}>Add comment</button>
                </div>
              </div>
            ) : note && <button className="dl-said" onClick={() => { setEditing(i); setVal(note.text); }}>{note.text}</button>}
          </div>
        );
      })}
    </pre>
  );
}

export function notesMessage(notes: LineNote[], rel: (p: string) => string): string {
  const by = new Map<string, LineNote[]>();
  for (const n of notes) by.set(n.path, [...(by.get(n.path) ?? []), n]);
  const parts = [...by].map(([p, ns]) => `${rel(p)}\n` + ns.map((n) => `> ${n.t === " " ? "" : n.t + " "}${n.line.trim()}\n${n.text}`).join("\n\n"));
  return `Comments on your changes:\n\n${parts.join("\n\n")}`;
}

function ToolBody({ content }: { content: ToolContent[] }) {
  return (
    <div className="tool-b">
      {content.map((c, i) => c.type === "text" ? <div key={i}>{c.text}</div> : <div key={i} className="tdiff"><div className="tdiff-p">{c.path}</div><DiffBlock oldText={c.oldText} newText={c.newText} /></div>)}
    </div>
  );
}

type FileChange = { path: string; added: number; removed: number; edits: { oldText: string; newText: string }[] };

function turnChanges(items: ThreadItem[]): FileChange[] {
  const by = new Map<string, FileChange>();
  for (const it of items) {
    if (it.kind !== "tool" || it.status === "failed") continue;
    for (const c of it.content) {
      if (c.type !== "diff") continue;
      let f = by.get(c.path);
      if (!f) by.set(c.path, (f = { path: c.path, added: 0, removed: 0, edits: [] }));
      const d = lineDiff(c.oldText, c.newText, 0);
      f.added += d.added; f.removed += d.removed;
      f.edits.push({ oldText: c.oldText, newText: c.newText });
    }
  }
  return [...by.values()];
}

function ChangesCard({ files, cwd, sessionId }: { files: FileChange[]; cwd?: string; sessionId?: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const [notes, setNotes] = useState<LineNote[]>([]);
  const [sending, setSending] = useState(false);
  const store = useStore();
  const onNote = (n: LineNote | { key: string; remove: true }) => setNotes((prev) => "remove" in n ? prev.filter((x) => x.key !== n.key) : [...prev.filter((x) => x.key !== n.key), n]);
  const sendNotes = async () => {
    if (!sessionId || !notes.length) return;
    setSending(true);
    try { await api.prompt(sessionId, notesMessage(notes, rel)); setNotes([]); }
    catch (e) { store.toast(e instanceof Error ? e.message : "Could not send the comments."); }
    finally { setSending(false); }
  };
  const add = files.reduce((n, f) => n + f.added, 0), del = files.reduce((n, f) => n + f.removed, 0);
  const rel = (p: string) => cwd && p.startsWith(cwd + "/") ? p.slice(cwd.length + 1) : p;
  return (
    <div className="msg"><div className="changes card">
      <div className="changes-h"><Icon.edit /> {files.length === 1 ? "1 file changed" : `${files.length} files changed`}<span className="cstat"><b className="a">+{add}</b> <b className="r">-{del}</b></span></div>
      {files.map((f) => {
        const r = rel(f.path), cut = r.lastIndexOf("/");
        return (
          <div key={f.path}>
            <button className={"changes-r" + (open === f.path ? " on" : "")} onClick={() => setOpen((v) => v === f.path ? null : f.path)} title={f.path}>
              <span className="fn">{r.slice(cut + 1)}</span>{cut > 0 && <span className="fd">{r.slice(0, cut)}</span>}
              <span className="cstat"><b className="a">+{f.added}</b> <b className="r">-{f.removed}</b></span>
              <Icon.chevron className={"tchev" + (open === f.path ? " flip" : "")} />
            </button>
            {open === f.path && f.edits.map((e, i) => <DiffBlock key={i} oldText={e.oldText} newText={e.newText} path={f.path} notes={notes} onNote={sessionId ? onNote : undefined} />)}
          </div>
        );
      })}
      {notes.length > 0 && (
        <div className="changes-notes">
          <span>{notes.length === 1 ? "1 comment" : `${notes.length} comments`}</span>
          <button className="pill" onClick={() => setNotes([])}>Discard</button>
          <button className="pill primary" disabled={sending} onClick={() => void sendNotes()}>Send to agent</button>
        </div>
      )}
    </div></div>
  );
}

export function shotNames(content: ToolContent[]): string[] {
  const out = new Set<string>();
  for (const c of content) if (c.type === "text") for (const m of c.text.matchAll(/[\w./~-]*?([\w.-]+\.(?:png|jpe?g|webp))\b/gi)) out.add(m[1]!);
  return [...out].slice(0, 4);
}

function Shots({ names }: { names: string[] }) {
  const [big, setBig] = useState<string | null>(null);
  const [gone, setGone] = useState<string[]>([]);
  const show = names.filter((n) => !gone.includes(n));
  if (!show.length) return null;
  return (
    <div className="shots">
      {show.map((n) => <img key={n} src={`/api/shot?name=${encodeURIComponent(n)}`} alt={`Screenshot ${n}`} loading="lazy" onClick={() => setBig(n)} onError={() => setGone((g) => [...g, n])} />)}
      {big && <div className="shot-big" role="dialog" aria-label="Screenshot" onClick={() => setBig(null)}><img src={`/api/shot?name=${encodeURIComponent(big)}`} alt={`Screenshot ${big}`} /></div>}
    </div>
  );
}

const ToolItem = memo(function ToolItem({ it }: { it: Extract<ThreadItem, { kind: "tool" }> }) {
  const [open, setOpen] = useState(false);
  const running = it.status === "in_progress" || it.status === "pending";
  const failed = it.status === "failed";
  const Glyph = Icon[TOOL_ICON[it.toolKind] ?? "terminal"];
  const squash = (t: string) => t.replace(/\s+/g, " ").replace(/…$/, "").trim().replace(/^[~/.]+/, "");
  const dup = !!it.detail && (squash(it.title).startsWith(squash(it.detail).slice(0, 24)) || squash(it.detail).startsWith(squash(it.title).slice(0, 24)));
  const detail = dup ? "" : it.detail;
  const code = it.toolKind === "execute";
  const body = it.content.length > 0;
  return (
    <div className={"tool" + (open ? " open" : "") + (running ? " running" : "") + (failed ? " failed" : "")}>
      <div className="tool-h" onClick={() => body && setOpen((v) => !v)} style={body ? undefined : { cursor: "default" }} title={it.title}>
        <span className="ti">{running ? <span className="spin" /> : <Glyph />}</span>
        <span className={"tt" + (code ? " code" : "") + (detail ? "" : " wide")}>{it.title}</span>
        {detail && <span className="det">{detail}</span>}
        {it.diffStat && <span className="det" style={{ color: "var(--diff-added)" }}>+{it.diffStat.added} <span style={{ color: "var(--diff-removed)" }}>-{it.diffStat.removed}</span></span>}
        <span className="st">{failed ? "failed" : ""}</span>
        {body && <Icon.chevron className={"tchev" + (open ? " flip" : "")} />}
      </div>
      {open && body && <ToolBody content={it.content} />}
      {!running && /screenshot/i.test(it.title) && <Shots names={shotNames(it.content)} />}
    </div>
  );
});

function PermissionItem({ it, sessionId }: { it: Extract<ThreadItem, { kind: "permission" }>; sessionId: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState("");
  if (it.resolved) {
    const chosen = it.options.find((o) => o.optionId === it.resolved);
    const word = it.resolved === "cancelled" ? "Cancelled" : chosen?.name ?? "Answered";
    const no = it.resolved === "cancelled" || /reject|deny/i.test(chosen?.kind ?? "");
    return (
      <div className={"tool" + (open ? " open" : "")}>
        <div className="tool-h" onClick={() => setOpen((v) => !v)} title={it.title}>
          <span className="ti"><Icon.shield /></span>
          <span className="tt code wide">{it.title}</span>
          <span className={"st perm-st" + (no ? " no" : "")}>{word}</span>
          <Icon.chevron className={"tchev" + (open ? " flip" : "")} />
        </div>
        {open && <div className="tool-b">{it.title}</div>}
      </div>
    );
  }
  return (
    <div className="perm">
      <div className="perm-h"><Icon.shield /> The agent asks to run this</div>
      <pre className="perm-cmd">{it.title}</pre>
      <div className="perm-acts">
        {it.options.map((o) => (
          <button key={o.optionId} className={"pill" + (/allow/i.test(o.kind) ? " primary" : "")} disabled={!!busy}
            onClick={() => { setBusy(o.optionId); void api.permission(sessionId, it.id, o.optionId).catch(() => setBusy("")); }}>
            {busy === o.optionId ? "…" : o.name}
          </button>
        ))}
      </div>
    </div>
  );
}

function ThoughtItem({ text, streaming }: { text: string; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  const lines = text.trim().split("\n").filter((l) => l.trim()).length;
  return (
    <div className="thought">
      <div className="thought-h" onClick={() => setOpen((v) => !v)}>
        <Icon.spark />
        <span className={streaming ? "shimmer" : ""}>{streaming ? "Thinking" : "Thought"}{!streaming && lines > 1 ? ` · ${lines} lines` : ""}</span>
        <Icon.chevron className={"tchev" + (open ? " flip" : "")} />
      </div>
      {open && <div className="thought-b"><Markdown text={text} /></div>}
    </div>
  );
}

function ErrorNote({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const clean = text.trim();
  const first = clean.split(/(?<=[.!?])\s|\n/)[0] ?? clean;
  const head = first.length > 140 ? first.slice(0, 137) + "…" : first;
  const more = clean.length > head.length + 1;
  const hint = /no deployments available|model.*(not found|unavailable|overloaded)|rate.?limit|quota|429|529/i.test(clean)
    ? "The provider cannot serve this model right now. Pick another model in the model menu, or try again later."
    : /not signed in|authentication|unauthor|401|403/i.test(clean) ? "Sign in to this agent in a terminal, then send the message again." : "";
  return (
    <div className="errnote" role="alert">
      <span className="errnote-i" aria-hidden>!</span>
      <div className="errnote-b">
        <b>{head}</b>
        {hint && <p>{hint}</p>}
        {more && open && <pre>{clean}</pre>}
        {more && <button className="linkbtn" onClick={() => setOpen((v) => !v)}>{open ? "Hide details" : "Details"}</button>}
      </div>
    </div>
  );
}

type MsgActs = { onEdit?: (it: ThreadItem) => void; onRetry?: (it: ThreadItem) => void; onBuild?: (it: ThreadItem) => Promise<void>; lastUser?: string; plans?: Set<string> };

function BuildBar({ onBuild }: { onBuild: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="planbar">
      <button className="pill" disabled={busy} onClick={() => { setBusy(true); void onBuild().finally(() => setBusy(false)); }}>
        <Icon.plan /> {busy ? "Starting…" : "Build from this plan"}
      </button>
      <span>Starts a fresh thread. Reply here to revise the plan.</span>
    </div>
  );
}

function BuildAsk({ plan }: { plan: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="bubble buildask">
      <div><Icon.plan /> Build this plan. Done means every acceptance criterion holds.</div>
      <button className="linkbtn" onClick={() => setOpen((v) => !v)}>{open ? "Hide the plan" : "Show the plan"}</button>
      {open && <div className="buildplan"><Markdown text={plan} /></div>}
    </div>
  );
}

function clock(ts: number): string {
  const d = new Date(ts);
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { day: "numeric", month: "short" })}, ${hm}`;
}

function MsgBar({ text, ts, onEdit, onRetry, user }: { text: string; ts: number; onEdit?: () => void; onRetry?: () => void; user?: boolean }) {
  const [done, setDone] = useState(false);
  const copy = () => { void navigator.clipboard.writeText(text).then(() => { setDone(true); window.setTimeout(() => setDone(false), 1200); }); };
  return (
    <div className={"msgbar" + (user ? " end" : "")}>
      <time dateTime={new Date(ts).toISOString()} title={new Date(ts).toLocaleString()}>{clock(ts)}</time>
      <button title={done ? "Copied" : "Copy"} aria-label="Copy" onClick={copy}>{done ? <Icon.check /> : <Icon.copy />}</button>
      {onEdit && <button title="Edit in a fork from here" aria-label="Edit in a fork from here" onClick={onEdit}><Icon.edit /></button>}
      {onRetry && <button title="Send again" aria-label="Send again" onClick={onRetry}><Icon.retry /></button>}
    </div>
  );
}

function Item({ it, sessionId, live, acts }: { it: ThreadItem; sessionId: string; live: boolean; acts?: MsgActs }) {
  if (it.kind === "message") {
    if (it.role === "user") {
      const asked = isPlanAsk(it.text);
      const built = planOfBuild(it.text);
      const shown = asked ? stripPlanAsk(it.text) : it.text;
      return (
      <div className="msg user">
        {it.images ? <span className="imgtag"><Icon.image /> {it.images === 1 ? "1 image" : `${it.images} images`}</span> : null}
        {asked && <span className="imgtag"><Icon.plan /> Plan first</span>}
        {built !== undefined ? <BuildAsk plan={built} /> : <div className="bubble">{shown}</div>}
        <MsgBar user text={built ?? shown} ts={it.ts} onEdit={acts?.onEdit && !live ? () => acts.onEdit!(it) : undefined} onRetry={acts?.onRetry && !live && acts.lastUser === it.id && !it.images ? () => acts.onRetry!(it) : undefined} />
      </div>
      );
    }
    if (it.role === "thought") return <ThoughtItem text={it.text} streaming={it.streaming && live} />;
    const done = !(it.streaming && live) && !!it.text.trim();
    return <div className="msg"><Markdown text={it.text} />{done && acts?.onBuild && acts.plans?.has(it.id) && <BuildBar onBuild={() => acts.onBuild!(it)} />}{done && <MsgBar text={it.text} ts={it.ts} />}</div>;
  }
  if (it.kind === "tool") return <div className="msg"><ToolItem it={it} /></div>;
  if (it.kind === "plan") return (
    <div className="msg"><div className="tool card"><div className="tool-b" style={{ fontFamily: "var(--fsans)" }}>
      {it.entries.map((e, i) => <div key={i} style={{ opacity: e.status === "completed" ? .55 : 1 }}>{e.status === "completed" ? "✓" : e.status === "in_progress" ? "▸" : "○"} {e.content}</div>)}
    </div></div></div>
  );
  if (it.kind === "permission") return <div className="msg"><PermissionItem it={it} sessionId={sessionId} /></div>;
  if (it.kind === "notice") return it.level === "error" ? <ErrorNote text={it.text} /> : <div className="notice info"><Icon.dots />{it.text}</div>;
  return null;
}

function Working({ agent, since, blocked }: { agent?: string; since: number; blocked: boolean }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = window.setInterval(() => tick((n) => n + 1), 1000); return () => window.clearInterval(t); }, []);
  const secs = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const time = secs >= 60 ? `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s` : `${secs}s`;
  return (
    <div className={"working" + (blocked ? " blocked" : "")} role="status">
      <span className="working-i"><AgentIcon agent={agent} /></span>
      <span className="shimmer">{blocked ? "Waiting for your answer" : "Working"}</span>
      {since > 0 && <span className="working-t">{time}</span>}
    </div>
  );
}

function Skeleton() {
  return (
    <div className="skel" aria-label="Loading the conversation">
      <i style={{ width: "38%", alignSelf: "flex-end", height: 34 }} /><i style={{ width: "82%" }} /><i style={{ width: "64%" }} /><i style={{ width: "74%" }} />
    </div>
  );
}

function TaskCard({ m, threadId }: { m: SessionMeta; threadId: string }) {
  const s = useStore();
  const [open, setOpen] = useState(true);
  const [sent, setSent] = useState(false);
  const task = m.task!;
  const role = s.settings?.roles?.find((r) => r.id === task.role);
  const name = role?.name ?? m.name ?? task.role ?? "Role";
  const working = m.status === "starting" || !!m.activeTurn;
  const blocked = m.agentState === "blocked";
  const failed = !working && !!m.error;
  const state = blocked ? "Needs you" : m.status === "starting" ? "Starting…" : working ? "Working…" : failed ? "Failed" : task.result ? "Done" : "Stopped";
  const toMain = () => {
    if (!task.result || sent) return;
    setSent(true);
    api.prompt(threadId, `${task.kind === "review" ? "Review" : "Result"} from ${name}:\n\n${task.result}`, undefined, "main")
      .then(() => s.toast("Sent to the main agent."), (err) => { setSent(false); s.toast(err instanceof Error ? err.message : "Could not send it."); });
  };
  return (
    <div className="msg">
      <div className={"taskcard" + (blocked ? " blocked" : failed ? " failed" : "")}>
        <div className="taskcard-h" onClick={() => setOpen((v) => !v)}>
          <AgentIcon agent={m.agent} />
          <b>{name}</b>
          <span className="tk-kind">{task.kind === "review" ? "reviewed this turn" : "took this message"}</span>
          <span className="sp" />
          <span className="tstate">{working && !blocked && <span className="spin" />}{state}</span>
          <Icon.chevron className={"tchev" + (open ? " flip" : "")} />
        </div>
        {open && (
          <div className="taskcard-b">
            {task.ask && <div className="task-ask" title={task.ask}>{task.ask}</div>}
            {task.result ? <div className="task-res"><Markdown text={task.result} /></div> : failed ? <div className="notice error">{m.error}</div> : <div className="task-wait">{blocked ? "It is waiting for your permission." : "No answer yet."}</div>}
            <div className="task-foot">
              <button className={"linkbtn" + (blocked ? " strong" : "")} onClick={() => s.openSession(m.id)}>{blocked ? "Open to answer" : "Open thread"}</button>
              {task.result && !working && <button className="linkbtn" onClick={toMain} disabled={sent}>{sent ? "Sent to main agent" : "Send to main agent"}</button>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function Thread({ sessionId, data, meta, tasks = [] }: { sessionId: string; data: ThreadData | undefined; meta: SessionMeta | undefined; tasks?: SessionMeta[] }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const items = data?.items ?? [];
  const turning = !!data?.state.activeTurn;
  const changeRows = useMemo(() => {
    const out: { ts: number; key: string; files: FileChange[] }[] = [];
    let turn: ThreadItem[] = [];
    const close = (open: boolean) => {
      const files = open ? [] : turnChanges(turn);
      const last = turn[turn.length - 1];
      if (files.length && last) out.push({ ts: last.ts, key: "chg-" + last.id, files });
      turn = [];
    };
    for (const it of items) {
      if (it.kind === "message" && it.role === "user") close(false);
      else turn.push(it);
    }
    close(turning);
    return out;
  }, [items, turning]);
  const rows: ({ ts: number; it: ThreadItem } | { ts: number; task: SessionMeta } | { ts: number; key: string; files: FileChange[] })[] = [];
  {
    let c = 0;
    const panelNote = (x?: ThreadItem) => x?.kind === "notice" && /side panel/.test(x.text);
    for (const [i, it] of items.entries()) {
      if (panelNote(it) && panelNote(items[i + 1])) continue;
      while (c < changeRows.length && changeRows[c]!.ts < it.ts) rows.push(changeRows[c++]!);
      if (c < changeRows.length && it.kind === "message" && it.role === "user" && changeRows[c]!.ts <= it.ts) rows.push(changeRows[c++]!);
      rows.push({ ts: it.ts, it });
    }
    while (c < changeRows.length) rows.push(changeRows[c++]!);
    for (const task of tasks) rows.push({ ts: task.createdAt ?? 0, task });
  }
  if (tasks.length) rows.sort((a, b) => a.ts - b.ts);
  const origin = meta?.task?.kind !== "handoff" && meta?.task ? meta.task.of : undefined;
  const store = useStore();
  const atBottom = useRef(true);
  const lastUser = [...items].reverse().find((it) => it.kind === "message" && it.role === "user")?.id;
  const plans = useMemo(() => {
    const out = new Set<string>();
    let asked = false;
    let last: string | undefined;
    const close = () => { if (asked && last) out.add(last); };
    for (const it of items) {
      if (it.kind !== "message") continue;
      if (it.role === "user") { close(); asked = isPlanAsk(it.text); last = undefined; }
      else if (it.role === "agent" && it.text.trim()) last = it.id;
    }
    if (!turning) close();
    return out;
  }, [items, turning]);
  const acts: MsgActs = {
    lastUser,
    plans,
    onBuild: async (it) => {
      try {
        const next = await api.buildPlan(sessionId, it.id, data?.state?.configOptions.find((c) => c.category === "model")?.currentValue);
        store.reload();
        store.openSession(next.id);
        store.toast("Building the plan in a fresh thread.");
      } catch (err) {
        store.toast(err instanceof Error ? err.message : "Could not start the build.");
      }
    },
    onEdit: async (it) => {
      if (it.kind !== "message") return;
      try {
        const next = await api.fork(sessionId, data?.state?.configOptions.find((c) => c.category === "model")?.currentValue, it.id);
        drafts.set(next.id, planOfBuild(it.text) ?? stripPlanAsk(it.text));
        store.reload();
        store.openSession(next.id);
        store.toast("Forked before that message. Edit it and send.");
      } catch (err) {
        store.toast(err instanceof Error ? err.message : "Could not fork the thread.");
      }
    },
    onRetry: async (it) => {
      if (it.kind !== "message") return;
      try { await api.prompt(sessionId, it.text); } catch (err) { store.toast(err instanceof Error ? err.message : "Could not send."); }
    },
  };

  useEffect(() => {
    const el = bodyRef.current; if (!el) return;
    if (atBottom.current) el.scrollTop = el.scrollHeight;
  }, [items, tasks]);

  const onScroll = () => {
    const el = bodyRef.current; if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  };

  const [find, setFind] = useState<{ q: string; at: number } | null>(null);
  const findInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const open = () => { setFind((f) => f ?? { q: "", at: 0 }); requestAnimationFrame(() => { findInput.current?.focus(); findInput.current?.select(); }); };
    const key = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "f") { e.preventDefault(); open(); } };
    window.addEventListener("keydown", key);
    window.addEventListener("podyum:find", open);
    return () => { window.removeEventListener("keydown", key); window.removeEventListener("podyum:find", open); };
  }, []);
  const needle = find?.q.trim().toLowerCase() ?? "";
  const hits = useMemo(() => {
    if (!needle) return [] as string[];
    const has = (t?: string) => !!t && t.toLowerCase().includes(needle);
    return items.filter((it) => (it.kind === "message" && has(it.text)) || (it.kind === "tool" && (has(it.title) || has(it.detail))) || (it.kind === "notice" && has(it.text))).map((it) => it.id);
  }, [items, needle]);
  const at = hits.length ? ((find?.at ?? 0) % hits.length + hits.length) % hits.length : 0;
  const hitId = hits[at];
  useEffect(() => {
    if (!hitId) return;
    bodyRef.current?.querySelector(`[data-iid="${CSS.escape(hitId)}"]`)?.scrollIntoView({ block: "center" });
  }, [hitId]);
  const step = (d: number) => setFind((f) => (f ? { ...f, at: f.at + d } : f));

  const exited = meta && meta.status === "exited";
  const busy = !!data?.state.activeTurn;
  let turnStart = 0;
  for (let i = items.length - 1; i >= 0 && !turnStart; i--) { const it = items[i]; if (it.kind === "message" && it.role === "user") turnStart = it.ts; }
  const blocked = items.some((it) => it.kind === "permission" && !it.resolved);
  return (
    <div className="body" ref={bodyRef} onScroll={onScroll}>
      {find && (
        <div className="findbar">
          <Icon.search />
          <input ref={findInput} value={find.q} placeholder="Find in this thread" onChange={(e) => setFind({ q: e.target.value, at: 0 })}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); } else if (e.key === "Escape") { e.preventDefault(); setFind(null); } }} />
          <span className="findn">{needle ? (hits.length ? `${at + 1} of ${hits.length}` : "No matches") : ""}</span>
          <button className="iconbtn" title="Previous match (Shift+Enter)" disabled={!hits.length} onClick={() => step(-1)}><Icon.chevron style={{ transform: "rotate(180deg)" }} /></button>
          <button className="iconbtn" title="Next match (Enter)" disabled={!hits.length} onClick={() => step(1)}><Icon.chevron /></button>
          <button className="iconbtn" title="Close (Esc)" onClick={() => setFind(null)}><Icon.x /></button>
        </div>
      )}
      <div className="thread">
        {origin && <div className="notice">Working for thread <button className="linkbtn" onClick={() => store.openSession(origin)}>{origin}</button>.</div>}
        {rows.map((r) => "files" in r ? <ChangesCard key={r.key} files={r.files} cwd={meta?.cwd} sessionId={sessionId} /> : "it" in r ? <div key={r.it.id} data-iid={r.it.id} className={"frow" + (r.it.id === hitId ? " hit" : "")}><Item it={r.it} sessionId={sessionId} live={busy} acts={meta?.task && meta.task.kind !== "handoff" ? undefined : acts} /></div> : <TaskCard key={r.task.id} m={r.task} threadId={sessionId} />)}
        {!data && <Skeleton />}
        {busy && <Working agent={meta?.agent} since={turnStart} blocked={blocked} />}
        {data?.state.error && !items.some((it) => it.kind === "notice" && it.text === data.state.error) && <ErrorNote text={data.state.error} />}
        {exited && (
          <div className="exited"><Icon.power /> {(meta?.agent || "agent")} is not running. Send a message to start it again.</div>
        )}
        {data?.state.queued.map((q) => (
          <div className="msg user" key={q.id}>
            <div className="bubble dim queued" title="Queued. Click ✕ to remove it.">
              {isPlanAsk(q.text) ? stripPlanAsk(q.text) : q.text}
              <button className="unqueue" title="Remove from queue" onClick={() => api.unqueue(sessionId, q.id)}><Icon.x /></button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
