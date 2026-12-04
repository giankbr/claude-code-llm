import type { PromptImage } from "./api";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "./api";
import { uiPrefs } from "./api";
import type { AgentInfo, Role, ThreadState } from "./api";
import { useStore } from "./store";
import { Dropdown, Icon } from "./ui";
import { AgentIcon } from "./agentIcons";
import { ModelPicker } from "./ModelPicker";

function mentionAt(text: string, caret: number): { query: string; start: number } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!m) return null;
  return { query: m[2], start: caret - m[2].length };
}

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

export const drafts = new Map<string, string>();

const SEND_MAX = 4.5 * 1024 * 1024;
const EDGE_MAX = 2576;

const readUrl = (b: Blob) => new Promise<string>((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => bad(r.error); r.readAsDataURL(b); });

async function fitImage(f: File): Promise<(PromptImage & { url: string }) | null> {
  const asIs = async (b: Blob, mime: string) => { const url = await readUrl(b); return { mime, data: url.slice(url.indexOf(",") + 1), url }; };
  if (f.type === "image/gif") return f.size <= SEND_MAX ? asIs(f, f.type) : null;
  if (f.size > 40 * 1024 * 1024) return null;
  const bmp = await createImageBitmap(f);
  const scale = Math.min(1, EDGE_MAX / Math.max(bmp.width, bmp.height));
  if (scale === 1 && f.size <= SEND_MAX) { bmp.close(); return asIs(f, f.type); }
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  const ctx = canvas.getContext("2d")!;
  const encode = (mime: string, q: number) => new Promise<Blob | null>((ok) => canvas.toBlob(ok, mime, q));
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  let mime = "image/jpeg";
  if (f.type === "image/png" || f.type === "image/webp") {
    const probe = await encode("image/webp", 0.9);
    if (probe?.type === "image/webp") { if (probe.size <= SEND_MAX) { bmp.close(); return asIs(probe, "image/webp"); } mime = "image/webp"; }
    else { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height); }
  }
  bmp.close();
  for (const q of [0.9, 0.8, 0.7, 0.55]) {
    const blob = await encode(mime, q);
    if (blob && blob.type === mime && blob.size <= SEND_MAX) return asIs(blob, mime);
  }
  return null;
}

export function Composer(props: {
  mode: "launch" | "thread";
  agents?: AgentInfo[];
  agentId?: string;
  onAgent?: (id: string, model?: string) => void;
  roles?: Role[];
  role?: string;
  onRole?: (id: string) => void;
  folderLabel?: string;
  mcp?: { id: string; name: string }[];
  mcpOff?: string[];
  onMcp?: (off: string[]) => void;
  recall?: string[];
  onHome?: () => void;
  onPickFolder?: () => void;
  worktree?: boolean;
  onWorktree?: (v: boolean) => void;
  also?: string[];
  onAlso?: (ids: string[]) => void;
  plan?: boolean;
  onPlan?: (v: boolean) => void;
  state?: ThreadState;
  sessionId?: string | null;
  exited?: boolean;
  onSend: (text: string, files?: string[], images?: PromptImage[]) => void;
  onStop?: () => void;
}) {
  const store = useStore();
  const modSend = uiPrefs(store.settings).sendKey === "mod-enter";
  const [changing, setChanging] = useState(false);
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
  useEffect(() => {
    const id = props.sessionId;
    const d = id ? drafts.get(id) : undefined;
    if (id && d !== undefined) { drafts.delete(id); setText(d); window.setTimeout(() => ta.current?.focus(), 0); }
  }, [props.sessionId]);
  const picked = useRef<Set<string>>(new Set());
  const ta = useRef<HTMLTextAreaElement>(null);
  const back = useRef(-1);
  const activeTurn = props.state?.activeTurn ?? false;

  const [images, setImages] = useState<(PromptImage & { url: string })[]>([]);
  const imageInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const addImages = (list: FileList | File[] | null | undefined) => {
    const all = [...(list ?? [])];
    const picked = all.filter((f) => IMAGE_TYPES.includes(f.type));
    if (all.length && !picked.length) { store.toast("Only PNG, JPEG, GIF and WebP images can be added."); return; }
    if (props.mode === "thread" && props.state?.prompt && !props.state.prompt.image && store.sessions.find((m) => m.id === props.sessionId)?.status === "running") {
      store.toast(`${agent?.name ?? "This agent"} does not accept images.`); return;
    }
    for (const f of picked) {
      void fitImage(f).then((img) => {
        if (!img) { store.toast(`${f.name || "The image"} is too large to send. Images up to 40 MB are made smaller automatically; GIFs must be under 5 MB.`); return; }
        setImages((prev) => {
          if (prev.length >= 6) { store.toast("At most 6 images per message."); return prev; }
          const total = [...prev, img].reduce((n, x) => n + x.data.length * 0.75, 0);
          if (total > 20 * 1024 * 1024) { store.toast("These images add up to more than 20 MB. Send some in the next message."); return prev; }
          return [...prev, img];
        });
      }, () => store.toast(`${f.name || "The image"} could not be read.`));
    }
  };
  const addRef = useRef(addImages);
  addRef.current = addImages;
  useEffect(() => {
    const files = (e: DragEvent) => [...(e.dataTransfer?.items ?? [])].some((i) => i.kind === "file");
    const shown = () => !!ta.current && ta.current.offsetParent !== null;
    const over = (e: DragEvent) => { if (!files(e)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = shown() ? "copy" : "none"; };
    const drop = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault();
      setDragging(false);
      if (shown() && e.dataTransfer?.files.length) addRef.current(e.dataTransfer.files);
    };
    const leave = (e: DragEvent) => { if (!e.relatedTarget) setDragging(false); };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    window.addEventListener("dragleave", leave);
    return () => { window.removeEventListener("dragover", over); window.removeEventListener("drop", drop); window.removeEventListener("dragleave", leave); };
  }, []);
  const onPaste = (e: React.ClipboardEvent) => {
    const list = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (!list.length) return;
    e.preventDefault();
    addImages(list);
  };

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

  const slashQ = /^\/([\w-]*)$/.exec(text)?.[1]?.toLowerCase() ?? null;
  const [slashOff, setSlashOff] = useState(false);
  const [ssel, setSsel] = useState(0);
  const slash = slashQ === null || slashOff ? [] : [
    ...(store.settings?.prompts ?? []).filter((p) => p.name.includes(slashQ)).map((p) => ({ key: "p:" + p.name, name: p.name, hint: p.body.split("\n")[0]!, saved: true, body: p.body })),
    ...(props.mode === "thread" ? props.state?.commands ?? [] : []).filter((c) => c.name.toLowerCase().includes(slashQ)).map((c) => ({ key: "c:" + c.name, name: c.name, hint: c.description ?? "", saved: false, body: "" })),
  ].slice(0, 12);
  useEffect(() => { setSsel(0); if (slashQ === null) setSlashOff(false); }, [slashQ]);
  const pickSlash = (it: (typeof slash)[number]) => {
    const el = ta.current;
    const next = it.saved ? it.body : `/${it.name} `;
    setText(next);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const m = it.saved ? /\{[^{}\n]{1,40}\}/.exec(next) : null;
      if (m) el.setSelectionRange(m.index, m.index + m[0].length); else el.setSelectionRange(next.length, next.length);
    });
  };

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
  const startMention = () => {
    const el = ta.current; if (!el) return;
    const at = el.selectionStart ?? text.length;
    const lead = at > 0 && !/\s/.test(text[at - 1]) ? " @" : "@";
    const next = text.slice(0, at) + lead + text.slice(at);
    setText(next);
    requestAnimationFrame(() => { el.focus(); const p = at + lead.length; el.setSelectionRange(p, p); setMention(mentionAt(next, p)); });
  };

  const submit = () => {
    const t = text.trim() || (images.length ? "Look at the attached image." : "");
    if (!t) return;
    const files = [...picked.current].filter((p) => t.includes("@" + p));
    props.onSend(t, files.length ? files : undefined, images.length ? images.map(({ mime, data }) => ({ mime, data })) : undefined);
    setText(""); setMention(null); setFiles([]); picked.current.clear(); back.current = -1; setImages([]);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (mention && files.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); setFsel((i) => Math.min(i + 1, files.length - 1)); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setFsel((i) => Math.max(i - 1, 0)); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pickFile(files[fsel]); return; }
      if (e.key === "Escape") { e.preventDefault(); setMention(null); return; }
    }
    if (slash.length && !(e.key === "Enter" && slash.some((it) => !it.saved && it.name.toLowerCase() === slashQ))) {
      if (e.key === "ArrowDown") { e.preventDefault(); setSsel((i) => Math.min(i + 1, slash.length - 1)); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setSsel((i) => Math.max(i - 1, 0)); return; }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing)) { e.preventDefault(); pickSlash(slash[Math.min(ssel, slash.length - 1)]!); return; }
      if (e.key === "Escape") { e.preventDefault(); setSlashOff(true); return; }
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
  const configPills = (props.state?.configOptions ?? []).filter((c) => (c.category === "mode" || !c.category) && c.id !== "model");

  const sendBtn = activeTurn ? (
    <button className="send stop" onClick={props.onStop} title="Stop"><span /></button>
  ) : (
    <button className="send" onClick={submit} disabled={!text.trim() && !images.length} title="Send"><Icon.up /></button>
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
        {slash.length > 0 && !(mention && files.length) && (
          <div className="menu mentionpop slashpop" role="listbox" aria-label="Prompts and commands">
            {slash.map((it, i) => (
              <button key={it.key} role="option" aria-selected={i === ssel} className={i === ssel ? "on" : ""} onMouseEnter={() => setSsel(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pickSlash(it)}>
                {it.saved ? <Icon.book /> : <Icon.terminal />}
                <b>/{it.name}</b>
                <span className="sh">{it.hint}</span>
                {it.saved && <span className="tag">saved</span>}
              </button>
            ))}
          </div>
        )}
        <div className="ctrayx">
          <div className={"cbox" + (dragging ? " drop" : "")}
            onDragOver={(e) => { if ([...e.dataTransfer.items].some((i) => i.kind === "file")) { e.preventDefault(); setDragging(true); } }}
            onDragLeave={() => setDragging(false)}>
            {images.length > 0 && (
              <div className="cimgs">
                {images.map((im, i) => (
                  <div key={i} className="cimg">
                    <img src={im.url} alt={`Image ${i + 1}`} />
                    <button title="Remove" onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}><Icon.x /></button>
                  </div>
                ))}
              </div>
            )}
            <input ref={imageInput} type="file" accept={IMAGE_TYPES.join(",")} multiple hidden onChange={(e) => { addImages(e.target.files); e.target.value = ""; }} />
            <textarea
              onPaste={onPaste}
              ref={ta}
              value={text}
              onChange={(e) => { back.current = -1; setText(e.target.value); syncMention(); }}
              onKeyDown={onKey}
              onKeyUp={syncMention}
              onClick={syncMention}
              placeholder={props.plan ? "Describe the change. The agent plans it first and edits nothing." : props.mode === "launch" ?"Ask anything…  The first message starts the thread" : (roles.length ? "Ask anything…  (@role to delegate, @ for files)" : "Ask anything…  (/ for commands, @ for files)")}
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
              <button className="pill icon" title="Add an image (or paste or drop one)" onClick={() => imageInput.current?.click()}><Icon.image /></button>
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
            {props.onPlan && (
              <button className={"mbtn" + (props.plan ? " on" : "")} aria-pressed={!!props.plan} onClick={() => props.onPlan!(!props.plan)} title="The agent writes a plan with acceptance criteria and edits nothing. Build it in a fresh thread when it looks right.">
                <Icon.plan /> Plan first
              </button>
            )}
            {props.mode === "launch" && (
              <>
                {props.onWorktree && !props.also?.length && (
                  <button className={"mbtn" + (props.worktree ? " on" : "")} onClick={() => props.onWorktree!(!props.worktree)} title="Start in a fresh git worktree">
                    <Icon.branch /> Worktree
                  </button>
                )}
                {props.onAlso && props.agents && (() => {
                  const also = props.also ?? [];
                  const flip = (id: string) => props.onAlso!(also.includes(id) ? also.filter((x) => x !== id) : [...also, id]);
                  return (
                    <Dropdown
                      align="right"
                      width={260}
                      trigger={() => <button className={"mbtn" + (also.length ? " on" : "")} title="Send the same message to more agents, each in its own worktree, and compare what they change"><Icon.sliders /> {also.length ? `Compare ${also.length + 1}` : "Compare"}</button>}
                      items={props.agents!.filter((a) => a.available).map((a) => ({ label: `Also ${a.name}`, icon: <AgentIcon agent={a.id} />, sub: a.detail, on: also.includes(a.id), disabled: !also.includes(a.id) && also.length >= 3, onClick: () => flip(a.id) }))}
                    />
                  );
                })()}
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
