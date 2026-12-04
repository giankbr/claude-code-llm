import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, uiPrefs } from "./api";
import type { QueueState, QueueTask, Automation, BuiltinReport, Checks, ClaudeConversation, ShareView, FontFamily, FoundMcp, McpServer, Role, Settings, SkillInfo, Team, Tokens, UsageReport } from "./api";
import { AgentIcon } from "./agentIcons";
import { useStore } from "./store";
import { BROWSER_MODES, useBrowserMode } from "./Browser";
import { Icon, useOutside } from "./ui";

const ACCENTS = ["#2f67f6", "#7c4ddb", "#d9480f", "#2f9e44", "#e8590c", "#c2255c", "#1098ad"];

function Seg({ val, opts, onPick }: { val: string; opts: [string, string][]; onPick: (v: string) => void }) {
  return (
    <div className="seg" style={{ padding: 0, gap: 6 }}>
      {opts.map(([v, l]) => <button key={v} className={v === val ? "on" : ""} onClick={() => onPick(v)}>{l}</button>)}
    </div>
  );
}
function Label({ children }: { children: React.ReactNode }) {
  return <div style={{ color: "var(--mfg)", fontSize: 12, marginBottom: 8 }}>{children}</div>;
}

type Draft = { id: string; name: string; enabled: boolean; command: string; args: string; env: string };
function toDraft(m: McpServer): Draft {
  return { id: m.id, name: m.name, enabled: m.enabled, command: m.command, args: m.args.join(" "), env: Object.entries(m.env).map(([k, v]) => `${k}=${v}`).join("\n") };
}
function fromDraft(d: Draft): McpServer {
  const env: Record<string, string> = {};
  for (const line of d.env.split("\n")) { const t = line.trim(); if (!t) continue; const i = t.indexOf("="); if (i > 0) env[t.slice(0, i).trim()] = t.slice(i + 1); }
  return { id: d.id, name: d.name.trim(), enabled: d.enabled, command: d.command.trim(), args: d.args.split(/\s+/).filter(Boolean), env };
}

function McpEditor({ draft, onChange, onSave, onCancel, err }: { draft: Draft; onChange: (d: Draft) => void; onSave: () => void; onCancel: () => void; err?: string }) {
  const field = { width: "100%", height: 32, border: "1px solid var(--border)", borderRadius: 7, background: "var(--box)", padding: "0 10px", fontSize: 13, fontFamily: "var(--fmono)" } as React.CSSProperties;
  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 9, padding: 12, display: "flex", flexDirection: "column", gap: 9, background: "var(--card)" }}>
      <input style={field} placeholder="Name" value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} />
      <input style={field} placeholder="Command (e.g. npx)" value={draft.command} onChange={(e) => onChange({ ...draft, command: e.target.value })} />
      <input style={field} placeholder="Arguments (space-separated)" value={draft.args} onChange={(e) => onChange({ ...draft, args: e.target.value })} />
      <textarea style={{ ...field, height: 60, padding: "8px 10px", resize: "vertical" } as React.CSSProperties} placeholder={"Environment, one NAME=value per line"} value={draft.env} onChange={(e) => onChange({ ...draft, env: e.target.value })} />
      <div style={{ color: "var(--mfg)", fontSize: 11 }}>Environment values are stored in plain text.</div>
      {err && <div className="notice error">{err}</div>}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
        <button className="pill" onClick={onCancel}>Cancel</button>
        <button className="send" style={{ width: "auto", padding: "0 14px", fontSize: 13 }} onClick={onSave} disabled={!draft.name.trim() || !draft.command.trim()}>Save server</button>
      </div>
    </div>
  );
}

function PromptsSection() {
  const s = useStore();
  const list = s.settings?.prompts ?? [];
  const [draft, setDraft] = useState<{ was?: string; name: string; body: string } | null>(null);
  const [err, setErr] = useState<string>();
  const field = { width: "100%", height: 32, border: "1px solid var(--border)", borderRadius: 7, background: "var(--box)", padding: "0 10px", fontSize: 13, fontFamily: "var(--fmono)" } as React.CSSProperties;
  const save = async (next: { name: string; body: string }[]) => {
    try { s.adoptSettings(await api.saveSettings({ prompts: next })); setErr(undefined); return true; }
    catch (e) { setErr(e instanceof Error ? e.message : "Could not save the prompts."); return false; }
  };
  const submit = async () => {
    if (!draft) return;
    const item = { name: draft.name.trim().toLowerCase().replace(/\s+/g, "-"), body: draft.body };
    const next = draft.was === undefined ? [...list, item] : list.map((p) => p.name === draft.was ? item : p);
    if (await save(next)) setDraft(null);
  };
  return (
    <>
      <p className="rolehint">Type <code>/</code> in the message box to pick one. Put a word in braces, like <code>{"{file}"}</code>, and it is selected when the prompt is inserted so you can type over it.</p>
      {list.map((p) => draft?.was === p.name ? null : (
        <Row key={p.name} title={"/" + p.name} hint={p.body.length > 140 ? p.body.slice(0, 140) + "…" : p.body}>
          <div style={{ display: "flex", gap: 6 }}>
            <button className="pill" onClick={() => { setErr(undefined); setDraft({ was: p.name, name: p.name, body: p.body }); }}>Edit</button>
            <button className="iconbtn" aria-label={`Remove /${p.name}`} title="Remove" onClick={() => void save(list.filter((x) => x.name !== p.name))}><Icon.trash /></button>
          </div>
        </Row>
      ))}
      {draft ? (
        <div style={{ border: "1px solid var(--border)", borderRadius: 9, padding: 12, display: "flex", flexDirection: "column", gap: 9, background: "var(--card)", marginTop: 10 }}>
          <input style={field} placeholder="Name, like review-pr" value={draft.name} autoFocus onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          <textarea style={{ ...field, height: 140, padding: "8px 10px", resize: "vertical", fontFamily: "inherit" } as React.CSSProperties} placeholder="What the agent should do" value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
          {err && <div className="notice error">{err}</div>}
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button className="pill" onClick={() => { setDraft(null); setErr(undefined); }}>Cancel</button>
            <button className="send" style={{ width: "auto", padding: "0 14px", fontSize: 13 }} onClick={() => void submit()} disabled={!draft.name.trim() || !draft.body.trim()}>Save prompt</button>
          </div>
        </div>
      ) : (
        <>
          {err && <div className="notice error">{err}</div>}
          {list.length < 50 && <button className="pill" style={{ marginTop: 10 }} onClick={() => { setErr(undefined); setDraft({ name: "", body: "" }); }}><Icon.plus /> Add prompt</button>}
        </>
      )}
    </>
  );
}

function FoundServers({ added }: { added: McpServer[] }) {
  const s = useStore();
  const [found, setFound] = useState<FoundMcp[] | null>(null);
  const [busy, setBusy] = useState("");
  useEffect(() => { api.mcpFound().then((r) => setFound(r.servers)).catch(() => setFound([])); }, []);
  const groups = useMemo(() => {
    const by = new Map<string, { first: FoundMcp; sources: string[] }>();
    for (const f of found ?? []) {
      const id = f.name + "\n" + (f.command ?? f.url ?? "");
      const g = by.get(id);
      if (g) { if (!g.sources.includes(f.source)) g.sources.push(f.source); }
      else by.set(id, { first: f, sources: [f.source] });
    }
    return [...by.values()];
  }, [found]);
  if (!groups.length) return null;
  const add = (f: FoundMcp) => {
    setBusy(f.key);
    api.mcpImport(f.key).then((st) => { s.adoptSettings(st); s.toast(`Added ${f.name}. New and woken threads get it.`); }, (e) => s.toast(e instanceof Error ? e.message : "Could not add it.")).finally(() => setBusy(""));
  };
  return (
    <>
      <div className="shead" style={{ marginTop: 18 }}><span>Found on this machine</span></div>
      <p className="rolehint">Already set up in your agent CLIs. Each CLI keeps using its own. Add one here to give it to every agent in Podyum.</p>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {groups.map(({ first: f, sources }) => {
          const has = added.some((m) => m.name === f.name);
          return (
            <div key={f.key} className="foundmcp">
              <Icon.server />
              <div className="fm-t">
                <div className="fm-n">{f.name} <span className="tag plain">{sources.join(", ")}</span></div>
                <code>{f.kind === "remote" ? f.url : `${f.command} ${(f.args ?? []).join(" ")}`}</code>
              </div>
              {f.kind === "remote" ? <span className="fm-note">Remote, stays with its CLI</span>
                : has ? <span className="fm-note">Added</span>
                : <button className="btn sm" disabled={busy === f.key} onClick={() => add(f)}>{busy === f.key ? "Adding…" : "Add"}</button>}
            </div>
          );
        })}
      </div>
    </>
  );
}

function ImportSection({ onClose }: { onClose: () => void }) {
  const s = useStore();
  const [list, setList] = useState<ClaudeConversation[] | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => { api.claudeHistory().then((r) => setList(r.conversations), (e) => setErr(e instanceof Error ? e.message : "Could not read the Claude CLI conversations.")); }, []);
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return (list ?? []).filter((c) => words.every((w) => (c.title + " " + c.cwd).toLowerCase().includes(w)));
  }, [list, q]);
  const open = (id: string) => { s.openSession(id); onClose(); };
  const bring = (c: ClaudeConversation) => {
    setBusy(c.sessionId);
    api.importClaude(c.sessionId).then((m) => { s.reload(); open(m.id); }, (e) => s.toast(e instanceof Error ? e.message : "Could not import it.")).finally(() => setBusy(""));
  };
  const ago = (t: number) => {
    const m = Math.max(0, Math.round((Date.now() - t) / 60000));
    return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
  };
  const size = (b: number) => (b < 1_000_000 ? `${Math.max(1, Math.round(b / 1000))} KB` : `${(b / 1_000_000).toFixed(1)} MB`);
  return (
    <>
      <p className="rolehint" style={{ marginTop: 0 }}>Conversations you had in the Claude CLI on this machine. Importing one makes a thread that shows what was said. Send a message there and Claude continues with the whole conversation. A long conversation uses a lot of your session limit when it wakes, so compact it first if you can.</p>
      {err && <div className="notice" style={{ padding: 10 }}>{err}</div>}
      {!list && !err && <div className="rolehint">Reading the Claude CLI logs…</div>}
      {list && !list.length && <div className="rolehint">No Claude CLI conversations were found on this machine.</div>}
      {list && list.length > 0 && (
        <>
          <input placeholder="Filter by text or folder" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: "100%", height: 32, border: "1px solid var(--border)", borderRadius: 7, background: "var(--box)", color: "var(--fg)", padding: "0 10px", fontSize: 13, marginBottom: 10 }} />
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {shown.map((c) => (
              <div key={c.sessionId} className="foundmcp">
                <Icon.chat />
                <div className="fm-t">
                  <div className="fm-n"><span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.title}</span></div>
                  <code>{c.cwd} · {ago(c.updatedAt)} · {size(c.size)}</code>
                </div>
                {c.threadId ? <button className="btn sm" onClick={() => open(c.threadId!)}>Open</button>
                  : <button className="btn sm" disabled={!!busy} onClick={() => bring(c)}>{busy === c.sessionId ? "Importing…" : "Import"}</button>}
              </div>
            ))}
            {!shown.length && <div className="rolehint">Nothing matches.</div>}
          </div>
        </>
      )}
    </>
  );
}

function PhoneSection() {
  const s = useStore();
  const [v, setV] = useState<ShareView | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState(0);
  useEffect(() => { api.share().then(setV, (e) => setErr(e instanceof Error ? e.message : "Could not read phone access.")); }, []);
  const set = (b: { on?: boolean; renew?: boolean }) => {
    setBusy(true);
    api.setShare(b).then((r) => { setV(r); setErr(""); if (b.renew) s.toast("New link made. Old links and phones no longer get in."); }, (e) => setErr(e instanceof Error ? e.message : "Could not change phone access.")).finally(() => setBusy(false));
  };
  const link = v?.links[Math.min(shown, (v?.links.length ?? 1) - 1)];
  return (
    <>
      <p className="rolehint" style={{ marginTop: 0 }}>Anyone with the link can run your agents, read your code and use the terminal. Share it with no one, and turn it off when you are done.</p>
      {err && <div className="notice" style={{ padding: 10 }}>{err}</div>}
      {v && (
        <>
          <Row title="Phone access" hint={v.on && !v.live ? v.error ?? "Not listening." : v.on ? `Listening on port ${v.port}.` : "Off."}>
            <Seg val={v.on ? "on" : "off"} opts={[["off", "Off"], ["on", "On"]]} onPick={(x) => !busy && set({ on: x === "on" })} />
          </Row>
          {v.on && v.live && v.links.length === 0 && <div className="notice" style={{ padding: 10 }}>This computer has no network address right now. Connect to Wi-Fi or turn on Tailscale.</div>}
          {v.on && v.live && link && (
            <div className="phonebox">
              <img src={"/api/share/qr?url=" + encodeURIComponent(link.url)} alt="QR code of the link" width={176} height={176} />
              <div className="phonebox-t">
                {v.links.length > 1 && (
                  <div className="seg" style={{ padding: 0, marginBottom: 8 }}>
                    {v.links.map((l, i) => <button key={l.url} className={i === shown ? "on" : ""} onClick={() => setShown(i)}>{l.label.replace(/ \(.*\)/, "")}</button>)}
                  </div>
                )}
                <div className="fm-n">{link.label}</div>
                <p className="rolehint">{link.label === "Tailscale" ? "Works anywhere your phone is on Tailscale. The connection is encrypted." : "Works on the same Wi-Fi. The connection is not encrypted, so use it only on a network you trust, or use Tailscale."} Scan the code with the phone's camera; the phone keeps access until you make a new link.</p>
                <div style={{ display: "flex", gap: 6 }}>
                  <button className="btn sm" onClick={() => navigator.clipboard.writeText(link.url).then(() => s.toast("Link copied."), () => s.toast("Could not copy the link."))}>Copy link</button>
                  <button className="btn sm" disabled={busy} onClick={() => set({ renew: true })}>New link</button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </>
  );
}

type AutoDraft = Omit<Automation, "createdAt" | "id"> & { id?: string };
const EVERY: [number, string][] = [[30, "Every 30 minutes"], [60, "Every hour"], [180, "Every 3 hours"], [360, "Every 6 hours"], [720, "Every 12 hours"]];

function AutomationCard({ auto, onSaved, onGone, onOpen, onCancel }: { auto: AutoDraft; onSaved: () => void; onGone?: () => void; onOpen: (id: string) => void; onCancel?: () => void }) {
  const s = useStore();
  const agents = s.agents.filter((a) => a.transport === "acp");
  const [d, setD] = useState<AutoDraft>(auto);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  useEffect(() => { setD(auto); }, [auto]);
  const isNew = !auto.id;
  const dirty = isNew || JSON.stringify(d) !== JSON.stringify(auto);
  const set = (p: Partial<AutoDraft>) => { setD((v) => ({ ...v, ...p })); setErr(""); };
  const fail = (e: unknown, what: string) => setErr(e instanceof Error ? e.message : what);
  const save = (patch: Partial<AutoDraft> = {}) => {
    setBusy("save");
    api.saveAutomation({ ...d, ...patch }).then(onSaved, (e) => fail(e, "Could not save it.")).finally(() => setBusy(""));
  };
  const run = () => {
    setBusy("run");
    api.runAutomation(auto.id!).then((m) => { s.reload(); onSaved(); onOpen(m.id); }, (e) => { fail(e, "Could not start it."); onSaved(); }).finally(() => setBusy(""));
  };
  const when = d.schedule.kind === "daily" ? "daily" : String(d.schedule.minutes);
  const ago = (t: number) => { const m = Math.max(0, Math.round((Date.now() - t) / 60000)); return m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
  return (
    <div className="rolecard">
      <div className="rolecard-r"><span className="k">Name</span><input className="field" value={d.name} maxLength={80} placeholder="Morning test run" onChange={(e) => set({ name: e.target.value })} /></div>
      <div className="rolecard-r"><span className="k">Agent</span>
        <select className="sselect" value={d.agent} onChange={(e) => set({ agent: e.target.value })}>
          {!agents.some((a) => a.id === d.agent) && <option value={d.agent}>{d.agent || "Choose an agent"}</option>}
          {agents.map((a) => <option key={a.id} value={a.id}>{a.name}{a.detail ? ` (${a.detail})` : ""}{a.available ? "" : " (needs setup)"}</option>)}
        </select>
      </div>
      <div className="rolecard-r"><span className="k">Folder</span><input className="field" value={d.cwd} maxLength={1000} placeholder="/Users/you/project" onChange={(e) => set({ cwd: e.target.value })} /></div>
      <div className="rolecard-r" style={{ alignItems: "flex-start" }}><span className="k" style={{ paddingTop: 7 }}>Prompt</span><textarea value={d.prompt} maxLength={20000} placeholder="What the agent should do each time, for example: run the tests and fix what fails." onChange={(e) => set({ prompt: e.target.value })} /></div>
      <div className="rolecard-r"><span className="k">When</span>
        <select className="sselect" value={when} onChange={(e) => set({ schedule: e.target.value === "daily" ? { kind: "daily", at: d.schedule.kind === "daily" ? d.schedule.at : "09:00" } : { kind: "interval", minutes: Number(e.target.value) } })}>
          {EVERY.map(([m, label]) => <option key={m} value={m}>{label}</option>)}
          {d.schedule.kind === "interval" && !EVERY.some(([m]) => m === (d.schedule as { minutes: number }).minutes) && <option value={d.schedule.minutes}>Every {d.schedule.minutes} minutes</option>}
          <option value="daily">Every day at</option>
        </select>
        {d.schedule.kind === "daily" && <input className="field" type="time" style={{ width: 110, flex: "none" }} value={d.schedule.at} onChange={(e) => e.target.value && set({ schedule: { kind: "daily", at: e.target.value } })} />}
      </div>
      {err && <p className="bad">{err}</p>}
      {!err && auto.lastError && <p className="bad">Last try: {auto.lastError}</p>}
      <div className="rolecard-f">
        {!isNew && <code>{auto.enabled ? "On" : "Off"}{auto.lastRunAt ? ` · last run ${ago(auto.lastRunAt)}` : " · not run yet"}</code>}
        {!isNew && auto.lastThreadId && s.sessions.some((m) => m.id === auto.lastThreadId) && <button className="linkbtn" onClick={() => onOpen(auto.lastThreadId!)}>Open last thread</button>}
        <span className="sp" />
        {onCancel && <button className="btn sm" onClick={onCancel}>Cancel</button>}
        {!isNew && <button className="btn sm" disabled={!!busy} onClick={() => save({ enabled: !auto.enabled })}>{auto.enabled ? "Turn off" : "Turn on"}</button>}
        {!isNew && <button className="btn sm" disabled={!!busy || dirty} title={dirty ? "Save first" : "Start a thread with this prompt now"} onClick={run}>{busy === "run" ? "Starting…" : "Run now"}</button>}
        {onGone && <button className="btn sm" disabled={!!busy} onClick={() => api.removeAutomation(auto.id!).then(onGone, (e) => fail(e, "Could not delete it."))}>Delete</button>}
        <button className="btn sm" disabled={!dirty || !!busy || !d.agent || !d.cwd.trim() || !d.prompt.trim()} onClick={() => save()}>{busy === "save" ? "Saving…" : isNew ? "Add" : "Save"}</button>
      </div>
    </div>
  );
}

const QSTATE: Record<QueueTask["status"], string> = { waiting: "Waiting", running: "Running", done: "Done", failed: "Failed", stopped: "Stopped" };

function QueueSection({ onClose }: { onClose: () => void }) {
  const s = useStore();
  const [q, setQ] = useState<QueueState | null>(null);
  const [err, setErr] = useState("");
  const first = s.settings?.defaultAgent && s.agents.some((a) => a.id === s.settings!.defaultAgent && a.available) ? s.settings.defaultAgent : s.agents.find((a) => a.transport === "acp" && a.available)?.id ?? "";
  const [d, setD] = useState({ text: "", agent: first, cwd: "", worktree: false });
  const act = (p: Promise<QueueState>) => p.then((r) => { setQ(r); setErr(""); }, (e) => setErr(e instanceof Error ? e.message : "Could not change the queue."));
  useEffect(() => {
    const load = () => api.queue().then((r) => { setQ(r); }, (e) => setErr(e instanceof Error ? e.message : "Could not read the queue."));
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, []);
  const add = () => act(api.queueAdd({ text: d.text, agent: d.agent || first, cwd: d.cwd || undefined, worktree: d.worktree || undefined })).then(() => setD((x) => ({ ...x, text: "" })));
  const open = (id: string) => { s.openSession(id); onClose(); };
  const waiting = q?.tasks.filter((t) => t.status === "waiting").length ?? 0;
  const ended = q?.tasks.filter((t) => t.status === "done" || t.status === "failed" || t.status === "stopped").length ?? 0;
  return (
    <>
      <p className="rolehint" style={{ marginTop: 0 }}>Each task starts in a new thread once the one before it has finished, including its checks and review. Leave it running and come back to the results. Every task uses your plan limits like a message you send.</p>
      {err && <div className="notice" style={{ padding: 10 }}>{err.includes("Unknown request") ? "The background service is older than this window. Restart it from Usage, then come back." : err}</div>}
      <div className="rolecard">
        <textarea className="field qtext" rows={3} maxLength={20000} value={d.text} placeholder="Add pagination to the orders table, with tests" onChange={(e) => setD({ ...d, text: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && d.text.trim()) add(); }} />
        <div className="rolecard-r"><span className="k">Agent</span>
          <select className="sselect" value={d.agent || first} onChange={(e) => setD({ ...d, agent: e.target.value })}>
            {s.agents.filter((a) => a.transport === "acp").map((a) => <option key={a.id} value={a.id} disabled={!a.available}>{a.name}</option>)}
          </select>
        </div>
        <div className="rolecard-r"><span className="k">Folder</span><input className="field" value={d.cwd} maxLength={1000} placeholder="~/project (empty is your home folder)" onChange={(e) => setD({ ...d, cwd: e.target.value })} /></div>
        <div className="rolecard-r"><span className="k">Worktree</span><Toggle label="Own worktree" on={d.worktree} onChange={(v) => setD({ ...d, worktree: v })} /><span className="rolehint" style={{ margin: 0 }}>A fresh branch per task, so tasks do not touch each other's files.</span></div>
        <div style={{ display: "flex", gap: 8 }}><button className="btn sm" disabled={!d.text.trim()} onClick={add}>Add to queue</button></div>
      </div>
      <div className="shead" style={{ marginTop: 16 }}>
        <span>{q ? (q.running ? "Running" : waiting ? `${waiting} waiting` : ended ? "All done" : "Empty") : "Loading…"}</span>
        <div style={{ display: "flex", gap: 6 }}>
          {ended > 0 && <button className="btn sm" onClick={() => act(api.queueClear())}>Clear finished</button>}
          {q && (q.running ? <button className="btn sm" onClick={() => act(api.queueRun(false))} title="The running task finishes, the next ones wait.">Pause</button> : <button className="btn sm on" disabled={!waiting} onClick={() => act(api.queueRun(true))}>Start</button>)}
        </div>
      </div>
      <div className="qlist">
        {q?.tasks.map((t, i) => (
          <div key={t.id} className={"qtask " + t.status}>
            <span className={"qst " + t.status}>{QSTATE[t.status]}</span>
            <div className="qbody">
              <p>{t.text}</p>
              <small><AgentIcon agent={t.agent} /> {s.allAgents.find((a) => a.id === t.agent)?.name ?? t.agent} · {t.cwd.split("/").filter(Boolean).pop() ?? t.cwd}{t.worktree ? " · own worktree" : ""}</small>
              {t.error && <small className="qerr">{t.error}</small>}
            </div>
            <div className="qacts">
              {t.threadId && <button className="linkbtn" onClick={() => open(t.threadId!)}>Open</button>}
              {t.status === "waiting" && i > 0 && <button className="iconbtn" aria-label="Move up" title="Move up" onClick={() => act(api.queueMove(t.id, -1))}><Icon.up /></button>}
              {t.status !== "running" && <button className="iconbtn" aria-label="Remove" title="Remove" onClick={() => act(api.queueRemove(t.id))}><Icon.x /></button>}
            </div>
          </div>
        ))}
        {q && !q.tasks.length && <p className="rolehint">Nothing queued yet.</p>}
      </div>
    </>
  );
}

function AutomationsSection({ onClose }: { onClose: () => void }) {
  const s = useStore();
  const [list, setList] = useState<Automation[] | null>(null);
  const [err, setErr] = useState("");
  const [adding, setAdding] = useState(false);
  const load = useCallback(() => { api.automations().then((r) => { setList(r.automations); setErr(""); }, (e) => setErr(e instanceof Error ? e.message : "Could not read the automations.")); }, []);
  useEffect(() => { load(); }, [load]);
  const open = (id: string) => { s.openSession(id); onClose(); };
  const first = s.agents.find((a) => a.transport === "acp" && a.available)?.id ?? "";
  return (
    <>
      <p className="rolehint" style={{ marginTop: 0 }}>An automation gives an agent the same prompt on a schedule, each time in a new thread. It runs while the background service runs, even with this window closed. Every run uses your plan limits like a message you send, so keep the prompt narrow and the schedule slow.</p>
      {err && <div className="notice" style={{ padding: 10 }}>{err.includes("Unknown request") ? "The background service is older than this window. Restart it from Usage, then come back." : err}</div>}
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {(list ?? []).map((a) => <AutomationCard key={a.id} auto={a} onSaved={load} onGone={load} onOpen={open} />)}
        {adding && <AutomationCard auto={{ name: "", agent: first, cwd: "", prompt: "", schedule: { kind: "daily", at: "09:00" }, enabled: true }} onSaved={() => { setAdding(false); load(); }} onOpen={open} onCancel={() => setAdding(false)} />}
      </div>
      {list && !adding && <button className="btn sm" style={{ marginTop: 12 }} disabled={list.length >= 20} onClick={() => setAdding(true)}>Add automation</button>}
    </>
  );
}

function McpSection() {
  const s = useStore();
  const browser = useBrowserMode();
  const servers = s.settings?.mcpServers ?? [];
  const [draft, setDraft] = useState<Draft | null>(null);
  const [err, setErr] = useState<string>();
  const [confirmDel, setConfirmDel] = useState<string>();

  const save = async (list: McpServer[]) => {
    setErr(undefined);
    try { await s.saveServers(list); return true; }
    catch (e) { setErr(e instanceof Error ? e.message : "Could not save."); return false; }
  };
  const commitDraft = async () => {
    const m = fromDraft(draft!);
    const rest = servers.filter((x) => x.id !== m.id);
    if (await save([...rest, m])) setDraft(null);
  };
  const toggle = (m: McpServer) => save(servers.map((x) => x.id === m.id ? { ...x, enabled: !x.enabled } : x));
  const del = (id: string) => { save(servers.filter((x) => x.id !== id)); setConfirmDel(undefined); };

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center" }}>
        <Label>MCP servers</Label>
        <div style={{ flex: 1 }} />
        {!draft && <button className="pill" onClick={() => { setErr(undefined); setDraft({ id: "", name: "", enabled: true, command: "", args: "", env: "" }); }}><Icon.plus /> Add server</button>}
      </div>
      <div className="bicard" style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <Icon.monitor />
        <div style={{ flex: 1 }}>
          <b>Browser for agents</b>
          <p style={{ margin: "2px 0 0", color: "var(--mfg)" }}>{browser.own ? "One of your servers below is already a Playwright browser, so Podyum adds none." : `Playwright in a headless browser: agents open pages, click, read console errors and take screenshots, shown in the thread and the Browser panel. ${BROWSER_MODES.find((m) => m.id === browser.mode)!.hint}`}</p>
        </div>
        {!browser.own && <div className="seg">{BROWSER_MODES.map((m) => <button key={m.id} className={browser.mode === m.id ? "on" : ""} onClick={() => void browser.set(m.id)}>{m.label}</button>)}</div>}
      </div>
      <div className="bicard" style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <Icon.ext />
        <div style={{ flex: 1 }}>
          <b>Your Chrome</b>
          <p style={{ margin: "2px 0 0", color: "var(--mfg)" }}>Agents drive the Chrome you already use, signed in to your sites, through Chrome DevTools. Needs Chrome 144 or newer: open chrome://inspect/#remote-debugging once and allow it. Chrome asks you each time an agent connects. Applies to threads started after you turn it on.</p>
        </div>
        <Toggle on={!!s.settings?.chrome} label="Let agents use your Chrome" onChange={(v) => void s.saveSettings({ chrome: v }).catch((e) => s.toast(e instanceof Error ? e.message : "Could not save."))} />
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {servers.length === 0 && !draft && <div className="notice" style={{ padding: "4px 2px" }}>No MCP servers yet. Add one to give agents extra tools.</div>}
        {servers.map((m) => (
          <div key={m.id} style={{ display: "flex", alignItems: "center", gap: 10, border: "1px solid var(--border)", borderRadius: 9, padding: "9px 11px", background: "var(--card)" }}>
            <Icon.server />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.name}</div>
              <div style={{ color: "var(--mfg)", fontSize: 11.5, fontFamily: "var(--fmono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.command} {m.args.join(" ")}</div>
            </div>
            {confirmDel === m.id ? (
              <><button className="pill" onClick={() => setConfirmDel(undefined)}>Keep</button><button className="pill" style={{ color: "var(--destructive)" }} onClick={() => del(m.id)}>Delete</button></>
            ) : (
              <>
                <button className="pill" onClick={() => toggle(m)} title={m.enabled ? "Enabled" : "Disabled"}>
                  <span style={{ width: 30, height: 18, borderRadius: 10, background: m.enabled ? "var(--primary-fill)" : "var(--muted)", position: "relative", transition: "background .15s" }}>
                    <span style={{ position: "absolute", top: 2, left: m.enabled ? 14 : 2, width: 14, height: 14, borderRadius: "50%", background: "#fff", transition: "left .15s" }} />
                  </span>
                </button>
                <button className="iconbtn" onClick={() => { setErr(undefined); setDraft(toDraft(m)); }}><Icon.edit /></button>
                <button className="iconbtn" onClick={() => setConfirmDel(m.id)}><Icon.x /></button>
              </>
            )}
          </div>
        ))}
        {draft && <McpEditor draft={draft} onChange={setDraft} onSave={commitDraft} onCancel={() => setDraft(null)} err={err} />}
        {err && !draft && <div className="notice error">{err}</div>}
      </div>
      <FoundServers added={servers} />
    </div>
  );
}

function Row({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="srow">
      <div className="srow-t"><b>{title}</b>{hint && <span>{hint}</span>}</div>
      <div className="srow-c">{children}</div>
    </div>
  );
}
function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button role="switch" aria-checked={on} aria-label={label} className={"toggle" + (on ? " on" : "")} onClick={() => onChange(!on)}><i /></button>;
}

let fontsOnce: Promise<FontFamily[]> | null = null;
function loadFonts(): Promise<FontFamily[]> {
  fontsOnce ??= api.fonts().then((r) => r.fonts).catch((err) => { fontsOnce = null; throw err; });
  return fontsOnce;
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = window.setTimeout(() => setV(value), ms); return () => window.clearTimeout(t); }, [value, ms]);
  return v;
}

const FONT_ROWS = 40;

function FontPicker({ value, mono, onPick }: { value: string; mono: boolean; onPick: (family: string) => void }) {
  const [open, setOpen] = useState(false);
  const [fonts, setFonts] = useState<FontFamily[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [q, setQ] = useState("");
  const query = useDebounced(q, 160);
  const [monoOnly, setMonoOnly] = useState(mono);
  const fallback = mono ? "var(--fmono)" : "var(--fsans)";
  const ref = useOutside(() => setOpen(false));
  useEffect(() => { loadFonts().then(setFonts, () => setFailed(true)); }, []);
  useEffect(() => { if (open) api.fonts().then((r) => { if (r.fonts.length) setFonts(r.fonts); }).catch(() => {}); }, [open]);
  const match = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (fonts ?? []).filter((f) => (!monoOnly || f.mono) && words.every((w) => f.family.toLowerCase().includes(w)));
  }, [fonts, query, monoOnly]);
  const shown = match.slice(0, FONT_ROWS);
  return (
    <div ref={ref} className="fontpick">
      <button className="sselect fontpick-b" onClick={() => setOpen((v) => !v)} style={value ? { fontFamily: `"${value}", ${fallback}` } : undefined}>
        <span>{value || "Choose a font…"}</span><Icon.chevron className={"chev" + (open ? " flip" : "")} />
      </button>
      {open && (
        <div className="menu fontpick-m">
          <div className="skfind"><Icon.search /><input autoFocus placeholder="Search fonts…" value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && q === query && shown[0]) { onPick(shown[0].family); setOpen(false); } }} /></div>
          <label className="fontpick-o"><input type="checkbox" checked={monoOnly} onChange={(e) => setMonoOnly(e.target.checked)} /> Monospace only</label>
          <div className="fontpick-l">
            {shown.map((f) => (
              <button key={f.family} className={f.family === value ? "on" : ""} onClick={() => { onPick(f.family); setOpen(false); }}>
                <span className="lbl"><span style={{ fontFamily: `"${f.family}", ${fallback}` }}>{f.family}</span></span>
                {f.family === value && <Icon.check className="tick" />}
              </button>
            ))}
            {match.length > shown.length && <div className="notice" style={{ padding: "8px 10px" }}>{match.length - shown.length} more. Type to narrow the list.</div>}
            {!fonts && !failed && <div className="notice" style={{ padding: 10 }}>Reading installed fonts…</div>}
            {failed && <div className="notice" style={{ padding: 10 }}>Could not list the fonts. Restart Podyum and try again.</div>}
            {fonts && match.length === 0 && <div className="notice" style={{ padding: 10 }}>{fonts.length ? "No font matches." : "No installed fonts were found."}</div>}
          </div>
        </div>
      )}
    </div>
  );
}

const SETUP: Record<string, { install: string; login: string }> = {
  claude: { install: "npm install -g @anthropic-ai/claude-code", login: "claude auth login" },
  codex: { install: "npm install -g @openai/codex", login: "codex login" },
  opencode: { install: "npm install -g opencode-ai", login: "opencode auth login" },
  gemini: { install: "npm install -g @google/gemini-cli@latest", login: "gemini" },
};

function Cmd({ label, cmd }: { label: string; cmd: string }) {
  const s = useStore();
  const copy = () => navigator.clipboard.writeText(cmd).then(() => s.toast("Copied"), () => s.toast("Could not copy"));
  return (
    <div className="cmdline">
      <span className="k">{label}</span>
      <code>{cmd}</code>
      <button className="btn sm" onClick={copy}>Copy</button>
    </div>
  );
}

function AgentsSection() {
  const s = useStore();
  const st = s.settings!;
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const agents = s.allAgents.filter((a) => a.transport === "acp");
  const usable = agents.filter((a) => !a.hidden);
  const claudes = agents.filter((a) => a.id === "claude" || a.login !== undefined);
  const pin = (id: string) => s.saveSettings({ claudeAccount: id, ...(st.defaultAgent && agents.find((a) => a.id === st.defaultAgent && (a.id === "claude" || a.login !== undefined)) ? { defaultAgent: id || st.defaultAgent } : {}) }).then(() => { s.refreshAgents(); s.refreshLimits(true); });
  useEffect(() => { s.refreshAgents(); }, []);
  const recheck = () => { setBusy(true); s.refreshAgents().finally(() => setBusy(false)); };
  return (
    <>
      <Row title="Default agent" hint="Preselected when you start a new thread.">
        <select className="sselect" value={st.defaultAgent ?? ""} onChange={(e) => s.saveSettings({ defaultAgent: e.target.value })}>
          <option value="">First available</option>
          {usable.map((a) => <option key={a.id} value={a.id} disabled={!a.available}>{a.name}{a.available ? "" : " (needs setup)"}</option>)}
        </select>
      </Row>
      <Row title="When an agent hits its limit" hint="The thread moves to this agent with the conversation so far and your last message is sent again.">
        <select className="sselect" value={st.fallback ?? ""} onChange={(e) => s.saveSettings({ fallback: e.target.value })}>
          <option value="">Stop and tell me</option>
          {usable.map((a) => <option key={a.id} value={a.id} disabled={!a.available}>Continue with {a.name}{a.available ? "" : " (needs setup)"}</option>)}
        </select>
      </Row>
      <Row title="Thread titles" hint="A short title written by Claude Haiku after the first reply, when the agent gives none. Uses a little of your Claude plan.">
        <Seg val={st.titles ?? "ai"} opts={[["ai", "Written by AI"], ["first", "First message"]]} onPick={(v) => s.saveSettings({ titles: v as "ai" | "first" })} />
      </Row>
      {claudes.length > 1 && (
        <Row title="Claude account" hint="Use one account for every thread, role and limit check. The others stay signed in but are not used.">
          <select className="sselect" value={st.claudeAccount ?? ""} onChange={(e) => pin(e.target.value)}>
            <option value="">All accounts</option>
            {claudes.map((a) => <option key={a.id} value={a.id} disabled={!a.available}>{a.detail ?? a.name}</option>)}
          </select>
        </Row>
      )}
      <div className="shead"><span>Installed agents</span><button className="btn sm" onClick={recheck} disabled={busy}>{busy ? "Checking…" : "Check again"}</button></div>
      <div className="alist">
        {agents.map((a) => {
          const base = SETUP[a.id] ?? (a.login ? SETUP.claude : undefined);
          const setup = base && a.login ? { ...base, login: a.login } : base;
          const shown = open === a.id || (!a.available && open === null && agents.find((x) => !x.available)?.id === a.id);
          return (
            <div key={a.id} className="acard">
              <button className="acard-h" onClick={() => setOpen(shown ? "" : a.id)}>
                <AgentIcon agent={a.id} />
                <span className="nm">{a.name}</span>
                {a.detail && <span className="acct">{a.detail}</span>}
                {st.defaultAgent === a.id && <span className="tag">Default</span>}
                {a.hidden ? <span className="state"><i />Not used</span> : <span className={"state " + (a.available ? "ok" : "warn")}><i />{a.available ? "Ready" : "Needs setup"}</span>}
                <Icon.chevron className={"chev" + (shown ? " flip" : "")} />
              </button>
              {shown && (
                <div className="acard-b">
                  {!a.available && <p className="why">{a.reason || "Not installed."}</p>}
                  {setup ? (
                    <>
                      <Cmd label={a.available ? "Update" : "Install"} cmd={setup.install} />
                      <Cmd label="Sign in" cmd={setup.login} />
                      <p className="hint">Run these in a terminal, then press Check again.</p>
                    </>
                  ) : <p className="hint">No setup steps are known for this agent.</p>}
                  {a.available && !a.hidden && st.defaultAgent !== a.id && <button className="btn sm" onClick={() => s.saveSettings({ defaultAgent: a.id })}>Make default</button>}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <RolesSection />
    </>
  );
}

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);

function RoleCard({ role, isNew, onSave, onDelete, onCancel }: { role: Role; isNew?: boolean; onSave: (r: Role) => Promise<void>; onDelete?: () => void; onCancel?: () => void }) {
  const s = useStore();
  const agents = s.agents.filter((a) => a.transport === "acp");
  const [d, setD] = useState<Role>(role);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setD(role); }, [role]);
  const dirty = isNew || JSON.stringify(d) !== JSON.stringify(role);
  const set = (p: Partial<Role>) => { setD((v) => ({ ...v, ...p })); setErr(""); };
  const save = () => {
    setBusy(true);
    onSave({ ...d, id: isNew ? slug(d.name) : d.id }).then(() => setErr(""), (e) => setErr(e instanceof Error ? e.message : "Could not save the role.")).finally(() => setBusy(false));
  };
  return (
    <div className="rolecard">
      <div className="rolecard-r"><span className="k">Name</span><input className="field" value={d.name} maxLength={40} placeholder="Reviewer" onChange={(e) => set({ name: e.target.value })} /></div>
      <div className="rolecard-r"><span className="k">Agent</span>
        <select className="sselect" value={d.agent} onChange={(e) => set({ agent: e.target.value })}>
          {!agents.some((a) => a.id === d.agent) && <option value={d.agent}>{d.agent || "Choose an agent"}</option>}
          {agents.map((a) => <option key={a.id} value={a.id}>{a.name}{a.detail ? ` (${a.detail})` : ""}{a.available ? "" : " (needs setup)"}</option>)}
        </select>
      </div>
      <div className="rolecard-r"><span className="k">Model</span><input className="field" value={d.model ?? ""} maxLength={80} placeholder="Agent default, or part of a model name such as opus" onChange={(e) => set({ model: e.target.value })} /></div>
      <div className="rolecard-r" style={{ alignItems: "flex-start" }}><span className="k" style={{ paddingTop: 7 }}>Instructions</span><textarea value={d.instructions ?? ""} maxLength={4000} placeholder="What this role should do, and how." onChange={(e) => set({ instructions: e.target.value })} /></div>
      <div className="rolecard-r"><span className="k">Keywords</span><input className="field" value={d.when ?? ""} maxLength={400} placeholder="For Auto: review, audit, security" onChange={(e) => set({ when: e.target.value })} /></div>
      {err && <p className="bad">{err}</p>}
      <div className="rolecard-f">
        {(isNew ? slug(d.name) : d.id) && <code>@{isNew ? slug(d.name) : d.id}</code>}
        <span className="sp" />
        {onCancel && <button className="btn sm" onClick={onCancel}>Cancel</button>}
        {onDelete && <button className="btn sm" onClick={onDelete}>Delete</button>}
        <button className="btn sm" onClick={save} disabled={busy || !dirty || !d.name.trim() || !d.agent}>{busy ? "Saving…" : "Save"}</button>
      </div>
    </div>
  );
}

const PRESETS: { name: string; blurb: string; tier?: "haiku" | "sonnet" | "opus"; when: string; instructions: string }[] = [
  { name: "Planner", blurb: "Breaks a task into steps before any code", tier: "opus", when: "plan, architecture, rencana, rancang",
    instructions: "Plan the work, do not write or change code. Read what you need, then answer with: the goal in one sentence, the files to touch, numbered steps small enough to do one at a time, and the risks or open questions. Keep it short." },
  { name: "Coder", blurb: "Implements a change, keeps it small", tier: "sonnet", when: "implement, refactor, benerin, implementasi",
    instructions: "Implement exactly what is asked, with the smallest change that works. Follow the code style already in the folder. Run the project's type check or tests when they exist. End with which files changed and what you verified." },
  { name: "Reviewer", blurb: "Checks changes for real bugs, edits nothing", tier: "sonnet", when: "review, audit, periksa",
    instructions: "Review the changes, do not edit files. Look at the actual diff. Report only real problems: bugs, broken behaviour, missed cases, security issues. One short item per problem with the file and line. Skip style and taste. Answer exactly \"No issues\" when there is nothing to fix." },
  { name: "Tester", blurb: "Writes and runs tests for a change", tier: "sonnet", when: "unit test, tests, coverage",
    instructions: "Write tests for the behaviour described, using the test tools the project already has. Cover the normal case, the edges and one failure case. Run them and report which pass and which fail. Do not change the code under test; report a bug instead." },
  { name: "Explainer", blurb: "Answers questions about the code, cheaply", tier: "haiku", when: "explain, jelasin, jelaskan",
    instructions: "Answer the question about this codebase. Read only what you need and change nothing. Be brief: the answer first, then the files and lines it comes from." },
  { name: "Researcher", blurb: "Looks things up and compares options", tier: "sonnet", when: "research, compare, bandingin, riset",
    instructions: "Research the question: read the code and the documentation, search the web when you can. Change nothing. Answer with a recommendation first, then the options you compared and their sources." },
];

function RolesSection() {
  const s = useStore();
  const st = s.settings!;
  const roles = st.roles ?? [];
  const team = st.team ?? {};
  const [adding, setAdding] = useState(false);
  const firstAgent = s.agents.find((a) => a.transport === "acp" && a.available)?.id ?? "";
  const saveRoles = async (next: Role[]) => {
    const saved = await api.saveSettings({ roles: next });
    await s.saveSettings({ roles: saved.roles ?? [], team: saved.team ?? {} });
  };
  const saveTeam = (p: Team) => s.saveSettings({ team: { ...team, ...p } });
  const presetAgent = s.agents.find((a) => a.id === st.defaultAgent && a.available && a.transport === "acp")?.id ?? firstAgent;
  const fromPreset = (p: (typeof PRESETS)[number]): Role => ({
    id: slug(p.name), name: p.name, agent: presetAgent, instructions: p.instructions, when: p.when,
    ...(p.tier && presetAgent.startsWith("claude") ? { model: p.tier } : {}),
  });
  const missing = PRESETS.filter((p) => !roles.some((r) => r.id === slug(p.name)));
  const [showPresets, setShowPresets] = useState(false);
  const addPresets = (list: typeof PRESETS) => {
    const room = 12 - roles.length;
    saveRoles([...roles, ...list.slice(0, room).map(fromPreset)]).then(
      () => s.toast(list.length === 1 ? `Added ${list[0].name}.` : `Added ${Math.min(room, list.length)} roles.`),
      (e) => s.toast(e instanceof Error ? e.message : "Could not add the role."),
    );
  };
  const presetsOpen = missing.length > 0 && presetAgent !== "" && (showPresets || roles.length === 0);
  return (
    <>
      <div className="shead"><span>Roles</span>
        <span style={{ display: "flex", gap: 6 }}>
          {roles.length > 0 && missing.length > 0 && <button className={"btn sm" + (showPresets ? " on" : "")} onClick={() => setShowPresets((v) => !v)}>Presets</button>}
          <button className="btn sm" onClick={() => setAdding(true)} disabled={adding || roles.length >= 12}>Add role</button>
        </span>
      </div>
      <p className="rolehint">A role is an agent with a job. In a thread, choose it from the role pill or start a message with <code>@name</code>; its answer appears in the thread.</p>
      <div className="rolelist">
        {roles.map((r) => (
          <RoleCard key={r.id} role={r} onSave={(n) => saveRoles(roles.map((x) => (x.id === r.id ? n : x)))} onDelete={() => { saveRoles(roles.filter((x) => x.id !== r.id)).catch((e) => s.toast(e instanceof Error ? e.message : "Could not delete the role.")); }} />
        ))}
        {adding && <RoleCard isNew role={{ id: "", name: "", agent: firstAgent }} onSave={async (n) => { await saveRoles([...roles, n]); setAdding(false); }} onCancel={() => setAdding(false)} />}
      </div>
      {presetsOpen && (
        <div className="presets">
          <div className="presets-h"><span>Ready-made roles, on {s.agents.find((a) => a.id === presetAgent)?.name ?? presetAgent}. Edit anything after adding.</span><button className="btn sm" onClick={() => addPresets(missing)} disabled={roles.length >= 12}>Add all</button></div>
          {missing.map((p) => (
            <div key={p.name} className="preset">
              <div className="preset-t"><b>{p.name}</b>{p.tier && presetAgent.startsWith("claude") && <span className="tag plain">{p.tier}</span>}<span>{p.blurb}</span></div>
              <button className="btn sm" onClick={() => addPresets([p])} disabled={roles.length >= 12}>Add</button>
            </div>
          ))}
        </div>
      )}
      {roles.length > 0 && (
        <>
          <Row title="Review after changes" hint="When the main agent changes files, this role reviews them, after the checks pass.">
            <select className="sselect" value={team.review ?? ""} onChange={(e) => saveTeam({ review: e.target.value })}>
              <option value="">Off</option>
              {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </select>
          </Row>
          {team.review && (
            <Row title="Send the review back" hint="The main agent gets the high and medium findings and fixes them (one round).">
              <Toggle on={team.sendBack !== false} onChange={(v) => saveTeam({ sendBack: v })} label="Send the review back" />
            </Row>
          )}
          <Row title="Route automatically" hint="New threads start on Auto: a message goes to the role whose keywords it contains.">
            <Toggle on={!!team.auto} onChange={(v) => saveTeam({ auto: v })} label="Route automatically" />
          </Row>
        </>
      )}
    </>
  );
}

function AddSkill({ onDone }: { onDone: () => void }) {
  const [source, setSource] = useState("");
  const [target, setTarget] = useState<"claude" | "shared">("claude");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ installed: { name: string; path: string }[]; skipped: { name: string; reason: string }[] } | null>(null);
  const install = async () => {
    if (!source.trim() || busy) return;
    setBusy(true); setError(""); setResult(null);
    try {
      const r = await api.installSkills(source.trim(), target);
      setResult(r);
      if (r.installed.length) { setSource(""); onDone(); }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not install from there.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="addskill">
      <div className="addskill-r">
        <input className="field" placeholder="owner/repo, a GitHub URL, or a folder path" value={source} onChange={(e) => setSource(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") install(); }} autoFocus spellCheck={false} autoCapitalize="off" autoCorrect="off" />
        <button className="btn" onClick={install} disabled={busy || !source.trim()}>{busy ? "Installing…" : "Install"}</button>
      </div>
      <div className="addskill-r">
        <span className="k">Install for</span>
        <div className="seg" style={{ padding: 0, gap: 6 }}>
          <button className={target === "claude" ? "on" : ""} onClick={() => setTarget("claude")}>Claude</button>
          <button className={target === "shared" ? "on" : ""} onClick={() => setTarget("shared")}>All agents</button>
        </div>
        <code>{target === "claude" ? "~/.claude/skills" : "~/.agents/skills"}</code>
      </div>
      <p className="hint">Every folder with a SKILL.md is installed. A GitHub link to one folder installs only that one. Skills are instructions your agents follow, so install only from sources you trust.</p>
      {error && <p className="bad">{error}</p>}
      {result && (
        <div className="addskill-res">
          {result.installed.map((x) => <p key={x.path} className="good"><Icon.check /> Installed <b>{x.name}</b> <code>{x.path}</code></p>)}
          {result.skipped.map((x) => <p key={x.name}>Skipped <b>{x.name}</b>: {x.reason}</p>)}
        </div>
      )}
    </div>
  );
}

function BuiltinSkills({ onChange }: { onChange: () => void }) {
  const s = useStore();
  const [r, setR] = useState<BuiltinReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => { api.builtinSkills().then(setR).catch(() => setR(null)); }, []);
  if (!r) return null;
  const flip = async (on: boolean, name?: string) => {
    setBusy(true);
    try {
      const next = await api.setBuiltinSkills(on, name);
      setR(next);
      onChange();
      if (next.parked) s.toast(`Turned off ${next.parked} of your skill${next.parked === 1 ? "" : "s"} that ${next.parked === 1 ? "does" : "do"} the same job. ${next.parked === 1 ? "It comes" : "They come"} back when you turn the Podyum one off.`);
      else if (next.restored) s.toast(`Turned ${next.restored} of your skill${next.restored === 1 ? "" : "s"} back on.`);
      if (next.kept) s.toast(`${next.kept} of your skill${next.kept === 1 ? " was" : "s were"} kept in ~/.podyum/skills-off because a folder of the same name exists again.`);
      if (next.left.length) s.toast(`${next.left.length} folder${next.left.length === 1 ? " was" : "s were"} left alone because you changed ${next.left.length === 1 ? "it" : "them"} or ${next.left.length === 1 ? "it is" : "they are"} not Podyum's.`);
    } catch (err) {
      s.toast(err instanceof Error ? err.message : "Could not change the Podyum skills.");
    } finally { setBusy(false); }
  };
  const label: Record<string, string> = { current: "", old: "update ready", edited: "changed by you", taken: "name in use", missing: "" };
  const parked = r.skills.flatMap((k) => k.parked);
  return (
    <div className="bicard">
      <div className="bicard-h">
        <div>
          <b>Podyum skills</b>
          <p>{r.skills.length} short skills for verifying, debugging, tests, plans, reviews, UI design, browser checks and recreating a website. Agents load one only when the task needs it. Installed into {r.roots.join(" and ")} for Claude, Codex, OpenCode and Gemini.</p>
        </div>
        <Toggle label="Podyum skills" on={r.installed} onChange={(v) => { if (!busy) void flip(v); }} />
      </div>
      {parked.length > 0 && <p className="bicard-n">Your {parked.join(", ")} {parked.length === 1 ? "is" : "are"} turned off while the Podyum skill that does the same job is on. Turning that one off brings {parked.length === 1 ? "it" : "them"} back.</p>}
      <button className="linkbtn" onClick={() => setOpen((v) => !v)}>{open ? "Hide the list" : "Show the list"}</button>
      {open && r.skills.map((k) => {
        const on = k.state === "current" || k.state === "old" || k.state === "edited";
        return (
          <div key={k.name} className="bicard-r">
            <code>{k.name}</code>
            <span>{k.description}{k.parked.length > 0 ? <em className="bicard-same"> Your {k.parked.join(", ")} is off while this is on.</em> : k.same.length > 0 && <em className="bicard-same"> Turning this on turns off your {k.same.join(", ")}, which does the same job.</em>}</span>
            <span className="bicard-t">
              {label[k.state] && <span className="tag plain">{label[k.state]}</span>}
              {k.state !== "taken" && k.state !== "edited" && <Toggle label={k.name} on={on} onChange={(v) => { if (!busy) void flip(v, k.name); }} />}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function SkillsSection() {
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [q, setQ] = useState("");
  const query = useDebounced(q, 160);
  const [src, setSrc] = useState("All");
  const load = () => api.skills().then((r) => setSkills(r.skills)).catch(() => setFailed(true));
  useEffect(() => { load(); }, []);
  const [adding, setAdding] = useState(false);
  const sources = useMemo(() => ["All", ...new Set((skills ?? []).map((x) => x.source))], [skills]);
  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (skills ?? []).filter((x) => {
      if (src !== "All" && x.source !== src) return false;
      const hay = `${x.name} ${x.description} ${x.plugin ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [skills, query, src]);
  if (failed) return <div className="notice" style={{ padding: "14px 0" }}>Could not read the skills on this machine. Restart Podyum and try again.</div>;
  return (
    <>
      <div className="skbar">
        <div className="skfind"><Icon.search /><input autoFocus placeholder="Search skills…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <span className="count">{skills ? `${shown.length} of ${skills.length}` : "Loading…"}</span>
        <button className={"btn sm" + (adding ? " on" : "")} onClick={() => setAdding((v) => !v)}><Icon.plus /> Add skill</button>
      </div>
      <BuiltinSkills onChange={load} />
      {adding && <AddSkill onDone={load} />}
      {sources.length > 2 && (
        <div className="seg skseg" style={{ padding: 0, gap: 6 }}>
          {sources.map((x) => <button key={x} className={x === src ? "on" : ""} onClick={() => setSrc(x)}>{x}</button>)}
        </div>
      )}
      <div className="sklist">
        {shown.map((x) => (
          <div key={x.path} className="skrow" title={x.description}>
            <div className="skrow-h"><b>{x.name}</b><span className="tag">{x.source}</span>{x.plugin && <span className="tag plain">{x.plugin}</span>}</div>
            {x.description && <p>{x.description}</p>}
            <code>{x.path}</code>
          </div>
        ))}
        {skills && shown.length === 0 && <div className="notice" style={{ padding: "14px 0" }}>{skills.length ? "No skill matches that search." : "No skills are installed yet."}</div>}
      </div>
    </>
  );
}

const fmtTok = (n: number) => n >= 1e9 ? (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);
const fresh = (t: Tokens) => t.input + t.output + t.cacheWrite;
const modelName = (id: string) => {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(id);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? "." + m[3] : ""}` : id;
};
const AGENT_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", gemini: "Gemini CLI" };
const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function PlanLimits() {
  const s = useStore();
  const [busy, setBusy] = useState(false);
  const load = (force: boolean) => { setBusy(true); s.refreshLimits(force).finally(() => setBusy(false)); };
  useEffect(() => { load(false); }, []);
  const [restarting, setRestarting] = useState(false);
  const restart = () => {
    setRestarting(true);
    api.restartDaemon().then(() => { s.reload(); s.refreshAgents(); load(true); }, (e) => s.toast(e instanceof Error ? e.message : "Could not restart it.")).finally(() => setRestarting(false));
  };
  return (
    <section className="usec">
      <header className="usec-h"><h3>Plan limits</h3><button className="btn sm" onClick={() => load(true)} disabled={busy}>{busy ? "Checking…" : "Refresh"}</button></header>
      {s.limitsError ? (
        <div className="stale">
          <p>{s.limitsError}</p>
          {/older than this window/.test(s.limitsError) && (
            <>
              <p className="hint">Restarting stops any turn that is running. Threads stay and wake with your next message.</p>
              <button className="btn sm" disabled={restarting} onClick={restart}>{restarting ? "Restarting…" : "Restart background service"}</button>
            </>
          )}
        </div>
      ) : !s.limits.length && <p className="rolehint">{busy ? "Asking each account…" : "No account with plan limits found."}</p>}
      <div className="plans">
        {s.limits.map((a) => (
          <div key={a.agent} className="plan">
            <div className="plan-h"><AgentIcon agent={a.agent} /><b>{a.name}</b>{a.detail && <span>{a.detail}</span>}{a.plan && <span className="tag plain">{a.plan}</span>}</div>
            {a.error && <p className="rolehint" style={{ margin: 0 }}>{a.error}</p>}
            {a.limits.map((l) => {
              const level = l.used >= 90 ? "hot" : l.used >= 70 ? "warm" : "";
              return (
                <div key={l.label} className={"limit " + level}>
                  <div className="limit-t">
                    <span>{l.label}</span>
                    <b>{l.used}%{level && <em>{level === "hot" ? "Almost out" : "Running high"}</em>}</b>
                  </div>
                  <i role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={l.used} aria-label={l.label}><b style={{ width: Math.max(l.used ? 1.5 : 0, l.used) + "%" }} /></i>
                  {l.resets && <small>Resets {l.resets}</small>}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
}

function PushRow() {
  const s = useStore();
  const st = s.settings!;
  const [url, setUrl] = useState(st.notify.push ?? "");
  const [busy, setBusy] = useState(false);
  const saved = (st.notify.push ?? "") === url.trim();
  const save = () => s.saveSettings({ notify: { ...st.notify, push: url.trim() } });
  const test = () => { setBusy(true); api.testPush().then(() => s.toast("Sent. Check your phone."), (e) => s.toast(e instanceof Error ? e.message : "Could not send it.")).finally(() => setBusy(false)); };
  return (
    <>
      <Row title="On your phone" hint="The same notifications, sent to an ntfy topic. Install the ntfy app, subscribe to a topic with a long random name, and paste its address here. Anyone who knows the name can read it.">
        <span />
      </Row>
      <div className="pushrow">
        <input className="field" value={url} maxLength={300} placeholder="https://ntfy.sh/podyum-a8f3k2q9" onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !saved && save()} />
        {!saved ? <button className="btn sm" onClick={save}>Save</button> : st.notify.push && <button className="btn sm" onClick={test} disabled={busy}>{busy ? "Sending…" : "Send a test"}</button>}
      </div>
    </>
  );
}

function UsageSection() {
  const [r, setR] = useState<UsageReport | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(true);
  const [hover, setHover] = useState<number | null>(null);
  const load = () => { setBusy(true); api.usage().then((d) => { setR(d); setErr(""); }, (e) => setErr(e instanceof Error ? e.message : "Could not read the usage.")).finally(() => setBusy(false)); };
  useEffect(load, []);
  if (!r) return <><PlanLimits /><p className="rolehint">{err || "Reading the session logs…"}</p></>;
  const maxDay = Math.max(1, ...r.days.map(fresh));
  const weekFresh = Math.max(1, fresh(r.week));
  const shown = hover !== null ? r.days[hover] : null;
  const dayLabel = (day: string) => { const d = new Date(day + "T12:00:00"); return { wd: WEEKDAY[d.getDay()], dm: `${d.getDate()}/${d.getMonth() + 1}` }; };
  const Stat = ({ label, t }: { label: string; t: Tokens }) => (
    <div className="ustat">
      <span>{label}</span>
      <b>{fmtTok(fresh(t))}</b>
      <small>{fmtTok(t.output)} written</small><small>{fmtTok(t.cacheRead)} re-read</small>
    </div>
  );
  const Share = ({ title, rows }: { title: string; rows: { key: string; name: string; hint: string; t: Tokens }[] }) => (
    <div className="ushare">
      <h4>{title}</h4>
      {rows.map((x) => {
        const pct = (fresh(x.t) / weekFresh) * 100;
        return (
          <div key={x.key} className="ushare-r" title={`${x.hint}\n${fresh(x.t).toLocaleString()} tokens, ${x.t.cacheRead.toLocaleString()} re-read from cache, ${x.t.messages.toLocaleString()} replies`}>
            <div className="ushare-t"><span>{x.name}</span><b>{fmtTok(fresh(x.t))}</b><em>{pct >= 1 ? Math.round(pct) : "<1"}%</em></div>
            <i><b style={{ width: Math.max(1, pct) + "%" }} /></i>
          </div>
        );
      })}
      {!rows.length && <p className="rolehint" style={{ margin: 0 }}>Nothing in the last 7 days.</p>}
    </div>
  );
  return (
    <>
      <PlanLimits />
      <section className="usec">
        <header className="usec-h"><h3>Tokens on this machine</h3><button className="btn sm" onClick={load} disabled={busy}>{busy ? "Reading…" : "Refresh"}</button></header>
        <div className="ucard">
          <div className="ustats"><Stat label="Last 5 hours" t={r.last5h} /><Stat label="Today" t={r.today} /><Stat label="Last 7 days" t={r.week} /></div>
          <div className="uchart">
            <div className="uchart-h">
              <span>{shown ? `${dayLabel(shown.day).wd} ${dayLabel(shown.day).dm}` : "Per day"}</span>
              <span className="uchart-v">{shown ? <><b>{fmtTok(fresh(shown))}</b> tokens · {fmtTok(shown.output)} written · {fmtTok(shown.cacheRead)} re-read · {shown.messages.toLocaleString()} replies</> : `Peak ${fmtTok(maxDay)}`}</span>
            </div>
            <div className="uchart-p" onMouseLeave={() => setHover(null)}>
              {r.days.map((d, i) => {
                const l = dayLabel(d.day);
                return (
                  <button key={d.day} className={"ucol" + (i === r.days.length - 1 ? " today" : "") + (hover === i ? " on" : "")} onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} onBlur={() => setHover(null)}
                    aria-label={`${l.wd} ${l.dm}: ${fresh(d).toLocaleString()} tokens`}>
                    <i><b style={{ height: fresh(d) ? Math.max(3, (fresh(d) / maxDay) * 100) + "%" : 0 }} /></i>
                    <span>{i === r.days.length - 1 ? "Today" : l.wd}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        <div className="ushares">
          {(r.agents?.length ?? 0) > 1 && <Share title="By agent, 7 days" rows={[...r.agents!].sort((a, b) => fresh(b) - fresh(a)).map((a) => ({ key: a.agent, name: AGENT_NAMES[a.agent] ?? a.agent, hint: a.agent, t: a }))} />}
          <Share title="By model, 7 days" rows={[...r.models].sort((a, b) => fresh(b) - fresh(a)).map((m) => ({ key: m.model, name: modelName(m.model), hint: m.model, t: m }))} />
          <Share title="By folder, 7 days" rows={[...r.folders].sort((a, b) => fresh(b) - fresh(a)).slice(0, 6).map((f) => ({ key: f.folder, name: f.folder.split("/").filter(Boolean).pop() ?? f.folder, hint: f.folder, t: f }))} />
        </div>
        <p className="unote">
          Tokens are input, output and cache writes. Text re-read from cache is listed apart: it costs about a tenth. Read from {r.sources.join(", ") || "no log folder"}{r.partial ? " (not every log was read in time)" : ""}, so it counts every session of these agents on this machine, also the ones started outside Podyum.
        </p>
      </section>
    </>
  );
}

function ChecksSection() {
  const s = useStore();
  const checks: Checks = s.settings?.checks ?? { on: false };
  const sid = s.activeTab?.sessionId ?? null;
  const [detected, setDetected] = useState<string | null>(null);
  const [command, setCommand] = useState(checks.command ?? "");
  const [format, setFormat] = useState(checks.format ?? "");
  useEffect(() => {
    setDetected(null);
    if (!sid) return;
    let live = true;
    api.scripts(sid).then((r) => { if (live) setDetected(r.check); }, () => {});
    return () => { live = false; };
  }, [sid]);
  const save = (p: Partial<Checks>) =>
    api.saveSettings({ checks: { ...checks, ...p } }).then(s.adoptSettings, (e) => s.toast(e instanceof Error ? e.message : "Could not save the checks."));
  const commit = (key: "command" | "format", value: string) => {
    if (value.trim() === (checks[key] ?? "")) return;
    save({ [key]: value.trim() });
  };
  const rounds = checks.rounds ?? 2;
  return (
    <>
      <p className="rolehint">After a turn that changed files, Podyum runs a command in the thread's folder. When it fails, the agent gets the errors and fixes them. The review role only starts once the checks pass.</p>
      <Row title="Check after each turn" hint="Runs only when the turn changed files.">
        <Toggle on={checks.on} onChange={(v) => save({ on: v })} label="Check after each turn" />
      </Row>
      <Row title="Check command" hint={detected ? `Empty uses ${detected}, found in this thread's folder.` : "Empty finds one per folder: a typecheck, check or lint script, tsc, cargo check or go vet."}>
        <input className="sinput" value={command} placeholder={detected ?? "Found per folder"} spellCheck={false}
          onChange={(e) => setCommand(e.target.value)} onBlur={() => commit("command", command)}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
      </Row>
      <Row title="Fix rounds" hint="How many times the agent is asked to fix failing checks for one message.">
        <Seg val={String(rounds)} opts={[["1", "1"], ["2", "2"], ["3", "3"], ["5", "5"]]} onPick={(v) => save({ rounds: Number(v) })} />
      </Row>
      <Row title="Format command" hint="Runs on the changed files before the check. The file paths are added at the end. Off when empty.">
        <input className="sinput" value={format} placeholder="npx prettier --write" spellCheck={false}
          onChange={(e) => setFormat(e.target.value)} onBlur={() => commit("format", format)}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
      </Row>
    </>
  );
}

type Section = "appearance" | "chat" | "prompts" | "terminal" | "agents" | "checks" | "usage" | "import" | "automations" | "queue" | "phone" | "skills" | "notifications" | "mcp";
type SectionInfo = { id: Section; label: string; icon: keyof typeof Icon; about: string; words?: string };
const GROUPS: { heading: string; items: SectionInfo[] }[] = [
  { heading: "General", items: [
    { id: "appearance", label: "Appearance", icon: "palette", about: "Theme, colours and fonts.", words: "theme dark light accent colour font text size bubble" },
    { id: "chat", label: "Chat", icon: "message", about: "How the conversation looks and how you send.", words: "width enter send" },
    { id: "prompts", label: "Prompts", icon: "book", about: "Messages you send often, ready under / in the message box.", words: "saved prompt snippet template slash" },
    { id: "terminal", label: "Terminal", icon: "terminal", about: "The built-in terminal.", words: "font size" },
    { id: "notifications", label: "Notifications", icon: "bell", about: "When Podyum tells you an agent needs you or is done.", words: "needs you finished alert" },
  ] },
  { heading: "Agents", items: [
    { id: "agents", label: "Agents and roles", icon: "bot", about: "The agents on this Mac, the roles you give them and how they hand work to each other.", words: "roles reviewer team route default model" },
    { id: "checks", label: "Checks", icon: "shield", about: "Typecheck, lint or tests after each turn, with the errors sent back to the agent.", words: "typecheck lint test format prettier rounds" },
    { id: "skills", label: "Skills", icon: "book", about: "Skills your agents can load when a task needs them.", words: "podyum skills install twin" },
    { id: "mcp", label: "MCP servers", icon: "server", about: "Extra tools for every agent, including a browser.", words: "mcp server browser playwright tools" },
  ] },
  { heading: "Work", items: [
    { id: "queue", label: "Queue", icon: "history", about: "Tasks that run one after another, each in its own thread.", words: "queue backlog batch overnight tasks" },
    { id: "automations", label: "Automations", icon: "calendar", about: "Prompts that start an agent on a schedule.", words: "schedule cron daily weekly" },
    { id: "import", label: "Import", icon: "download", about: "Bring Claude CLI conversations into Podyum.", words: "claude history conversation" },
  ] },
  { heading: "Account", items: [
    { id: "usage", label: "Usage", icon: "gauge", about: "Plan limits and tokens used by the Claude CLI.", words: "limits tokens plan session week cost" },
    { id: "phone", label: "Phone", icon: "phone", about: "Use Podyum from your phone or another computer while this window is open, over the local network or Tailscale.", words: "phone mobile qr tailscale share" },
  ] },
];
const SECTIONS: SectionInfo[] = GROUPS.flatMap((g) => g.items);

export function SettingsModal({ onClose, initial }: { onClose: () => void; initial?: string }) {
  const s = useStore();
  const [sec, setSec] = useState<Section>(SECTIONS.find((x) => x.id === initial)?.id ?? "appearance");
  const [q, setQ] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape" && !document.querySelector(".menu, .ovl")) onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  useEffect(() => { scroll.current?.scrollTo(0, 0); }, [sec]);
  const st = s.settings;
  if (!st) return null;
  const ui = uiPrefs(st);
  const mod = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl";
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (x: SectionInfo) => words.every((w) => `${x.label} ${x.about} ${x.words ?? ""}`.toLowerCase().includes(w));
  const info = SECTIONS.find((x) => x.id === sec)!;
  return (
    <div className="settings" role="dialog" aria-label="Settings">
      <nav className="settings-nav">
        <button className="settings-back" onClick={onClose}><Icon.back /> Back to threads</button>
        <label className="settings-find"><Icon.search /><input placeholder="Search settings" value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { const first = SECTIONS.find(hit); if (first) { setSec(first.id); setQ(""); } } if (e.key === "Escape") { e.stopPropagation(); setQ(""); } }} /></label>
        {GROUPS.map((g) => {
          const items = g.items.filter(hit);
          if (!items.length) return null;
          return (
            <div key={g.heading} className="settings-group">
              <div className="settings-gh">{g.heading}</div>
              {items.map((x) => {
                const I = Icon[x.icon];
                return <button key={x.id} className={x.id === sec ? "on" : ""} aria-current={x.id === sec ? "page" : undefined} onClick={() => { setSec(x.id); setQ(""); }}><I /> {x.label}</button>;
              })}
            </div>
          );
        })}
        {words.length > 0 && !SECTIONS.some(hit) && <div className="settings-none">No settings match.</div>}
      </nav>
      <div className="settings-body" ref={scroll}>
        <div className="settings-col">
          <header className="settings-top">
            <h1>{info.label}</h1>
            <p>{info.about}</p>
          </header>
          <div className="settings-scroll">
            {sec === "appearance" && (
              <>
                <Row title="Theme"><Seg val={st.theme} opts={[["dark", "Dark"], ["light", "Light"]]} onPick={(v) => s.saveSettings({ theme: v as "dark" | "light" })} /></Row>
                <Row title="Accent" hint="Send button, links and the tinted message bubble.">
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
                    {ACCENTS.map((c) => (
                      <button key={c} onClick={() => s.saveSettings({ accent: c })} title={c}
                        style={{ width: 24, height: 24, borderRadius: 7, background: c, border: st.accent === c || (!st.accent && c === "#2f67f6") ? "2px solid var(--fg)" : "2px solid transparent", cursor: "pointer" }} />
                    ))}
                  </div>
                </Row>
                <Row title="Text size"><Seg val={st.textSize} opts={[["small", "Small"], ["normal", "Normal"], ["large", "Large"]]} onPick={(v) => s.saveSettings({ textSize: v as Settings["textSize"] })} /></Row>
                <Row title="Interface font" hint="Menus, chat text and everything that is not code."><Seg val={ui.font} opts={[["inter", "Inter"], ["satoshi", "Satoshi"], ["system", "System"], ["mono", "Mono"], ["custom", "Local…"]]} onPick={(v) => s.saveUi({ font: v as "inter" | "satoshi" | "system" | "mono" | "custom" })} /></Row>
                {ui.font === "custom" && (
                  <Row title="Local interface font" hint={ui.fontName ? "From the fonts installed on this Mac." : "Pick one of the fonts installed on this Mac."}>
                    <FontPicker value={ui.fontName} mono={false} onPick={(name) => s.saveUi({ font: "custom", fontName: name })} />
                  </Row>
                )}
                <Row title="Code font" hint="Code blocks, tool rows and the terminal."><Seg val={ui.monoFont} opts={[["paper", "Paper"], ["system", "System"], ["jetbrains", "JetBrains"], ["custom", "Local…"]]} onPick={(v) => s.saveUi({ monoFont: v as "paper" | "system" | "jetbrains" | "custom" })} /></Row>
                {ui.monoFont === "custom" && (
                  <Row title="Local code font" hint={ui.monoFontName ? "From the fonts installed on this Mac." : "Pick one of the fonts installed on this Mac."}>
                    <FontPicker value={ui.monoFontName} mono onPick={(name) => s.saveUi({ monoFont: "custom", monoFontName: name })} />
                  </Row>
                )}
                <Row title="Your messages" hint="Colour of the bubble around what you send."><Seg val={ui.bubble} opts={[["accent", "Accent tint"], ["neutral", "Grey"]]} onPick={(v) => s.saveUi({ bubble: v as "accent" | "neutral" })} /></Row>
              </>
            )}
            {sec === "chat" && (
              <>
                <Row title="Chat width" hint="How wide the conversation column is."><Seg val={ui.chatWidth} opts={[["narrow", "Narrow"], ["normal", "Normal"], ["wide", "Wide"]]} onPick={(v) => s.saveUi({ chatWidth: v as "narrow" | "normal" | "wide" })} /></Row>
                <Row title="Send with" hint={ui.sendKey === "enter" ? "Shift+Enter starts a new line." : "Enter starts a new line."}><Seg val={ui.sendKey} opts={[["enter", "Enter"], ["mod-enter", `${mod}+Enter`]]} onPick={(v) => s.saveUi({ sendKey: v as "enter" | "mod-enter" })} /></Row>
              </>
            )}
            {sec === "terminal" && (
              <Row title="Font size" hint="Applies to open terminals right away.">
                <div className="stepper">
                  <button onClick={() => s.saveUi({ termFontSize: Math.max(10, ui.termFontSize - 0.5) })} disabled={ui.termFontSize <= 10}>−</button>
                  <span>{ui.termFontSize}px</span>
                  <button onClick={() => s.saveUi({ termFontSize: Math.min(18, ui.termFontSize + 0.5) })} disabled={ui.termFontSize >= 18}>+</button>
                </div>
              </Row>
            )}
            {sec === "prompts" && <PromptsSection />}
            {sec === "agents" && <AgentsSection />}
            {sec === "checks" && <ChecksSection />}
            {sec === "usage" && <UsageSection />}
            {sec === "import" && <ImportSection onClose={onClose} />}
            {sec === "automations" && <AutomationsSection onClose={onClose} />}
            {sec === "queue" && <QueueSection onClose={onClose} />}
            {sec === "phone" && <PhoneSection />}
            {sec === "skills" && <SkillsSection />}
            {sec === "notifications" && (
              <>
                <Row title="Needs you" hint="An agent is waiting for an answer or a permission."><Toggle label="Needs you" on={st.notify.needsYou} onChange={(v) => s.saveSettings({ notify: { ...st.notify, needsYou: v } })} /></Row>
                <Row title="Finished" hint="An agent finished its turn while you were away."><Toggle label="Finished" on={st.notify.done} onChange={(v) => s.saveSettings({ notify: { ...st.notify, done: v } })} /></Row>
                <PushRow />
              </>
            )}
            {sec === "mcp" && <McpSection />}
          </div>
        </div>
      </div>
    </div>
  );
}
