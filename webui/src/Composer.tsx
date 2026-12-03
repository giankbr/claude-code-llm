import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api";
import { uiPrefs } from "./api";
import type { AgentInfo, Role, ThreadState } from "./api";
import { useStore } from "./store";
import { Dropdown, Icon } from "./ui";
import { AgentIcon } from "./agentIcons";
import { ModelPicker } from "./ModelPicker";

// The "@token" immediately before the caret, or null. Used for file mentions.
function mentionAt(text: string, caret: number): { query: string; start: number } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  return { query: m[2], start: caret - m[2].length };
}

// Composer in Troupe's shape: an outer tray holding a raised input card, with a
// 40px foot row under it (folder / worktree on the left, actions on the right).
export function Composer(props: {
  mode: "launch" | "thread";
  agents?: AgentInfo[];
  agentId?: string;
  onAgent?: (id: string, model?: string) => void;
  /** Thread mode: the roles a message can go to, and which one is chosen ("main", "auto" or a role id). */
  roles?: Role[];
  role?: string;
  onRole?: (id: string) => void;
  folderLabel?: string;
  /** Thread mode: the user's enabled MCP servers, which of them this thread goes without, and the switch. */
  mcp?: { id: string; name: string }[];
  mcpOff?: string[];
  onMcp?: (off: string[]) => void;
  /** Thread mode: what the user sent before, oldest first, for recall with the up arrow. */
  recall?: string[];
  onHome?: () => void;
  onPickFolder?: () => void;
  worktree?: boolean;
  onWorktree?: (v: boolean) => void;
  state?: ThreadState;
  sessionId?: string | null;
  exited?: boolean;
  onSend: (text: string, files?: string[]) => void;
  onStop?: () => void;
}) {
  const store = useStore();
  const modSend = uiPrefs(store.settings).sendKey === "mod-enter";
  const [changing, setChanging] = useState(false);
  // Change model / mode / effort. A stopped agent cannot take the change, so it is
  // started again first; failures are shown instead of being dropped.
  const changeConfig = async (configId: string, value: string) => {
    const id = props.sessionId;
    if (!id || changing) return;
    setChanging(true);
    try {
      const meta = store.sessions.find((m) => m.id === id);
      if (meta?.status === "exited") {
        store.toast("Starting the agent again…");
        await api.resume(id);
      }
      if (!meta || meta.status !== "running") {
        const until = Date.now() + 45_000;
        for (;;) {
          const now = (await api.list()).find((m) => m.id === id);
          if (now?.status === "running") break;
          if (now?.status === "exited" && Date.now() > until - 43_000) throw new Error(now.error || "The agent did not start.");
          if (Date.now() > until) throw new Error("The agent took too long to start.");
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      await api.config(id, configId, value);
      store.reload();
    } catch (err) {
      store.toast(err instanceof Error ? err.message : "Could not change that setting.");
    } finally {
      setChanging(false);
    }
  };
  const [text, setText] = useState("");
  const picked = useRef<Set<string>>(new Set());
  const ta = useRef<HTMLTextAreaElement>(null);
  // How far back the recalled prompt is: -1 is the user's own text, 0 the last prompt sent.
  const back = useRef(-1);
  const activeTurn = props.state?.activeTurn ?? false;

  // @-file mention (thread mode only, needs a session to list files)
  const [mention, setMention] = useState<{ query: string; start: number } | null>(null);
  const [files, setFiles] = useState<string[]>([]);
  const [fsel, setFsel] = useState(0);

  useLayoutEffect(() => {
    const el = ta.current; if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.4) + "px";
  }, [text]);

  useEffect(() => {
    if (!mention || !props.sessionId) { setFiles([]); return; }
    const sid = props.sessionId;
    const t = setTimeout(() => { api.files(sid, mention.query).then((r) => { setFiles(r.files); setFsel(0); }).catch(() => setFiles([])); }, 140);
    return () => clearTimeout(t);
  }, [mention?.query, props.sessionId]);

  const syncMention = () => {
    const el = ta.current; if (!el || props.mode !== "thread") { setMention(null); return; }
    setMention(mentionAt(el.value, el.selectionStart ?? el.value.length));
  };
  const pickFile = (path: string) => {
    if (!mention) return;
    const el = ta.current!;
    const end = (el.selectionStart ?? mention.start);
    const next = text.slice(0, mention.start) + path + " " + text.slice(end);
    picked.current.add(path);
    setText(next); setMention(null); setFiles([]);
    requestAnimationFrame(() => { el.focus(); const p = mention.start + path.length + 1; el.setSelectionRange(p, p); });
  };
  // The paperclip starts a file mention at the caret.
  const startMention = () => {
    const el = ta.current; if (!el) return;
    const at = el.selectionStart ?? text.length;
    const lead = at > 0 && !/\s/.test(text[at - 1]) ? " @" : "@";
    const next = text.slice(0, at) + lead + text.slice(at);
    setText(next);
    requestAnimationFrame(() => { el.focus(); const p = at + lead.length; el.setSelectionRange(p, p); setMention(mentionAt(next, p)); });
  };

  const submit = () => {
    const t = text.trim();
    if (!t) return;
    const files = [...picked.current].filter((p) => t.includes("@" + p));
    props.onSend(t, files.length ? files : undefined);
    setText(""); setMention(null); setFiles([]); picked.current.clear(); back.current = -1;
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (mention && files.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); setFsel((i) => Math.min(i + 1, files.length - 1)); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setFsel((i) => Math.max(i - 1, 0)); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pickFile(files[fsel]); return; }
      if (e.key === "Escape") { e.preventDefault(); setMention(null); return; }
    }
    const past = props.recall ?? [];
    const el = ta.current;
    if (e.key === "ArrowUp" && past.length && el && el.selectionStart === 0 && el.selectionEnd === 0 && (!text || back.current >= 0) && back.current < past.length - 1) {
      e.preventDefault(); back.current += 1; setText(past[past.length - 1 - back.current]);
      requestAnimationFrame(() => el.setSelectionRange(0, 0));
      return;
    }
    if (e.key === "ArrowDown" && back.current >= 0 && el && el.selectionStart === el.value.length) {
      e.preventDefault(); back.current -= 1; setText(back.current >= 0 ? past[past.length - 1 - back.current] : "");
      return;
    }
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    const send = modSend ? e.metaKey || e.ctrlKey : !e.shiftKey;
    if (send) { e.preventDefault(); submit(); }
  };

  const agent = props.agents?.find((a) => a.id === props.agentId);
  const u = props.state?.usage;
  const ctx = u && u.size > 0 ? { used: u.used, size: u.size, pct: Math.round((u.used / u.size) * 100) } : null;
  const plan = store.limits.find((l) => l.agent === props.agentId)?.limits.find((l) => l.label === "Current session");
  // Offered only when the agent has a /compact command of its own.
  const canCompact = !!props.sessionId && (props.state?.commands ?? []).some((c) => c.name === "compact");
  const [compacting, setCompacting] = useState(false);
  const compact = () => {
    if (!props.sessionId || compacting) return;
    setCompacting(true);
    api.prompt(props.sessionId, "/compact", undefined, "main")
      .then(() => store.toast("Compacting the conversation…"), (e) => store.toast(e instanceof Error ? e.message : "Could not compact."))
      .finally(() => window.setTimeout(() => setCompacting(false), 1500));
  };
  const roles = props.roles ?? [];
  // Model and effort live in the model picker; what is left (the permission mode, agent-specific switches) stays as pills.
  const configPills = (props.state?.configOptions ?? []).filter((c) => (c.category === "mode" || !c.category) && c.id !== "model");

  const sendBtn = activeTurn ? (
    <button className="send stop" onClick={props.onStop} title="Stop"><span /></button>
  ) : (
    <button className="send" onClick={submit} disabled={!text.trim()} title="Send"><Icon.up /></button>
  );

  return (
    <div className="foot">
      <div className="cwrap" style={{ position: "relative" }}>
        {mention && files.length > 0 && (
          <div className="menu mentionpop">
            {files.map((f, i) => (
              <button key={f} className={i === fsel ? "on" : ""} onMouseEnter={() => setFsel(i)} onClick={() => pickFile(f)}>
                <Icon.file /> <span style={{ fontFamily: "var(--fmono)", fontSize: 12.5 }}>{f}</span>
              </button>
            ))}
          </div>
        )}
        <div className="ctrayx">
          <div className="cbox">
            <textarea
              ref={ta}
              value={text}
              onChange={(e) => { back.current = -1; setText(e.target.value); syncMention(); }}
              onKeyDown={onKey}
              onKeyUp={syncMention}
              onClick={syncMention}
              placeholder={props.mode === "launch" ? "Ask anything…  The first message starts the thread" : (roles.length ? "Ask anything…  (@role to delegate, @ for files)" : "Ask anything…  (/ for commands, @ for files)")}
              rows={props.mode === "launch" ? 3 : 1}
              name="composer"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-1p-ignore
              data-lpignore="true"
            />
            <div className="ctray">
              {props.mode === "launch" && props.agents && (
                <Dropdown
                  trigger={(o) => <button className="pill agentpill"><AgentIcon agent={props.agentId} /><span>{agent?.name ?? "Agent"}</span><Icon.chevron className={"chev" + (o ? " flip" : "")} /></button>}
                  width={240}
                  items={props.agents.map((a) => ({ label: a.name, icon: <AgentIcon agent={a.id} />, sub: a.available ? a.detail : (a.reason || "Not installed"), disabled: !a.available, on: a.id === props.agentId, onClick: () => props.onAgent?.(a.id) }))}
                />
              )}
              {props.mode === "thread" && configPills.map((c) => (
                <Dropdown
                  key={c.id}
                  trigger={(o) => <button className={"pill" + (c.category === "mode" || c.id === "mode" ? " modepill" : "")} title={c.name} disabled={changing} style={changing ? { opacity: .6 } : undefined}><span>{c.options.find((x) => x.value === c.currentValue)?.name ?? c.currentValue}</span><Icon.chevron className={"chev" + (o ? " flip" : "")} /></button>}
                  items={c.options.map((x) => ({ label: x.name, sub: x.description, on: x.value === c.currentValue, onClick: () => { if (x.value !== c.currentValue) void changeConfig(c.id, x.value); } }))}
                />
              ))}
              <div className="sp" />
              {props.mode === "thread" && props.sessionId && props.agents && (
                <ModelPicker
                  agents={props.agents} agentId={props.agentId} state={props.state} busy={activeTurn} changing={changing}
                  onConfig={(id, v) => void changeConfig(id, v)} onAgent={props.onAgent}
                  roles={roles} role={props.role} onRole={props.onRole}
                  onCompact={canCompact ? compact : undefined}
                />
              )}
              {props.mode === "thread" && props.sessionId && (
                <button className="pill icon" title="Mention a file" onClick={startMention}><Icon.clip /></button>
              )}
              {sendBtn}
            </div>
          </div>
          <div className="cfoot">
            {props.mode === "launch" ? (
              <>
                <button className="mbtn" onClick={props.onPickFolder} title="Choose the folder this thread works in"><Icon.folder /> <span>{props.folderLabel ?? "Home folder"}</span> <Icon.chevron className="chev" /></button>
                {props.onHome && props.folderLabel !== "Home folder" && <button className="mbtn icon" onClick={props.onHome} title="Back to the home folder"><Icon.x /></button>}
              </>
            ) : (
              <>
                {props.onPickFolder
                  ? <button className="mbtn" onClick={props.onPickFolder} title="Move this thread to another folder"><Icon.folder /> <span>{props.folderLabel ?? "Home folder"}</span> <Icon.chevron className="chev" /></button>
                  : <span className="cfolder"><Icon.folder /> <span>{props.folderLabel ?? "Home folder"}</span></span>}
                {props.onMcp && props.mcp && props.mcp.length > 0 && (() => {
                  const off = props.mcpOff ?? [];
                  const on = props.mcp.filter((m) => !off.includes(m.id)).length;
                  return (
                    <Dropdown width={230} trigger={() => <button className="mbtn" title="MCP servers of this thread. Fewer servers leave more room in the context."><Icon.server /> <span>{on} of {props.mcp!.length} MCP</span></button>}
                      items={props.mcp.map((m) => ({ label: m.name, on: !off.includes(m.id), onClick: () => props.onMcp!(off.includes(m.id) ? off.filter((x) => x !== m.id) : [...off, m.id]) }))} />
                  );
                })()}
                {agent && <span className="cfolder cacct" title={`This thread runs on ${agent.name}${agent.detail ? " (" + agent.detail + ")" : ""}`}><AgentIcon agent={agent.id} /> <span>{agent.name}{agent.detail ? ` · ${agent.detail}` : ""}</span></span>}
              </>
            )}
            <div className="sp" />
            {props.mode === "launch" && (
              <>
                {props.onWorktree && (
                  <button className={"mbtn" + (props.worktree ? " on" : "")} onClick={() => props.onWorktree!(!props.worktree)} title="Start in a fresh git worktree">
                    <Icon.branch /> Worktree
                  </button>
                )}
              </>
            )}
            {props.mode === "thread" && plan && (
              <span className={"cctx" + (plan.used >= 90 ? " hot" : plan.used >= 70 ? " warm" : "")} title={`${agent?.name ?? "This account"}: ${plan.used}% of the current session limit used.${plan.resets ? " Resets " + plan.resets + "." : ""} See Settings, Usage for the week.`}>
                <i><b style={{ width: Math.min(100, plan.used) + "%" }} /></i>{plan.used}% session
              </span>
            )}
            {props.mode === "thread" && ctx && (
              <span className={"cctx" + (ctx.pct >= 80 ? " hot" : ctx.pct >= 60 ? " warm" : "")} title={`Context: ${ctx.used.toLocaleString()} of ${ctx.size.toLocaleString()} tokens. Every message re-reads all of it, so a full context costs more per turn. Start a new thread (or switch the agent) to reset it.`}>
                <i><b style={{ width: Math.min(100, ctx.pct) + "%" }} /></i>{ctx.pct}% context
              </span>
            )}
            {props.mode === "thread" && ctx && canCompact && ctx.pct >= 25 && (
              <button className={"mbtn compactbtn" + (ctx.pct >= 60 ? " warm" : "")} disabled={activeTurn || compacting} onClick={compact} title="Summarise the conversation so far and continue with a small context. Each reply then costs far fewer tokens. Small details may be lost.">
                {compacting ? "Compacting…" : "Compact"}
              </button>
            )}
            {props.mode === "thread" && activeTurn && <span className="cworking"><span className="spin" /> Working…</span>}
          </div>
        </div>
      </div>
    </div>
  );
}
