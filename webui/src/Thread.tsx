import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { SessionMeta, ThreadItem } from "./api";
import type { ThreadData } from "./store";
import { Markdown } from "./md";
import { Icon } from "./icons";

function ToolItem({ it }: { it: Extract<ThreadItem, { kind: "tool" }> }) {
  const [open, setOpen] = useState(false);
  const stWord = it.status === "in_progress" ? "running" : it.status === "pending" ? "…" : it.status === "failed" ? "failed" : "";
  const body = it.content.map((c) => c.type === "text" ? c.text : `--- ${c.path}\n${c.newText}`).join("\n");
  return (
    <div className={"tool" + (open ? " open" : "")}>
      <div className="tool-h" onClick={() => setOpen((v) => !v)}>
        <span className="ti"><Icon.terminal /></span>
        <span className="tt">{it.title}</span>
        {it.detail && <span className="det">{it.detail}</span>}
        {it.diffStat && <span className="det" style={{ color: "var(--diff-added)" }}>+{it.diffStat.added} <span style={{ color: "var(--diff-removed)" }}>-{it.diffStat.removed}</span></span>}
        <span className="st">{stWord}</span>
        {body && <Icon.chevron className={"tchev" + (open ? " flip" : "")} />}
      </div>
      {open && body && <div className="tool-b">{body}</div>}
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
        <span>{streaming ? "Thinking" : "Thought"}{lines > 1 ? ` · ${lines} lines` : ""}</span>
        {streaming && <span className="spin" />}
        <Icon.chevron className={"tchev" + (open ? " flip" : "")} />
      </div>
      {open && <div className="thought-b"><Markdown text={text} /></div>}
    </div>
  );
}

function Item({ it, sessionId }: { it: ThreadItem; sessionId: string }) {
  if (it.kind === "message") {
    if (it.role === "user") return <div className="msg user"><div className="bubble">{it.text}</div></div>;
    if (it.role === "thought") return <ThoughtItem text={it.text} streaming={it.streaming} />;
    return <div className="msg"><Markdown text={it.text} />{it.streaming && <span className="spin" style={{ marginTop: 4 }} />}</div>;
  }
  if (it.kind === "tool") return <div className="msg"><ToolItem it={it} /></div>;
  if (it.kind === "plan") return (
    <div className="msg"><div className="tool card"><div className="tool-b" style={{ fontFamily: "var(--fsans)" }}>
      {it.entries.map((e, i) => <div key={i} style={{ opacity: e.status === "completed" ? .55 : 1 }}>{e.status === "completed" ? "✓" : e.status === "in_progress" ? "▸" : "○"} {e.content}</div>)}
    </div></div></div>
  );
  if (it.kind === "permission") return (
    <div className="msg"><div className="tool card"><div className="tool-h" style={{ cursor: "default" }}>{it.title}</div>
      {!it.resolved && <div className="tool-b" style={{ display: "flex", gap: 8, fontFamily: "var(--fsans)" }}>
        {it.options.map((o) => <button key={o.optionId} className="pill" style={{ background: "var(--muted)" }} onClick={() => api.permission(sessionId, it.id, o.optionId)}>{o.name}</button>)}
      </div>}
      {it.resolved && <div className="tool-b" style={{ fontFamily: "var(--fsans)", color: "var(--mfg)" }}>{it.resolved === "cancelled" ? "Cancelled" : "Answered"}</div>}
    </div></div>
  );
  if (it.kind === "notice") return <div className={"notice" + (it.level === "error" ? " error" : "")}>{it.text}</div>;
  return null;
}

export function Thread({ sessionId, data, meta }: { sessionId: string; data: ThreadData | undefined; meta: SessionMeta | undefined }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const items = data?.items ?? [];
  const atBottom = useRef(true);

  useEffect(() => {
    const el = bodyRef.current; if (!el) return;
    if (atBottom.current) el.scrollTop = el.scrollHeight;
  }, [items]);

  const onScroll = () => {
    const el = bodyRef.current; if (!el) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  };

  const exited = meta && meta.status === "exited";
  return (
    <div className="body" ref={bodyRef} onScroll={onScroll}>
      <div className="thread">
        {items.map((it) => <Item key={it.id} it={it} sessionId={sessionId} />)}
        {data?.state.error && <div className="notice error">{data.state.error}</div>}
        {exited && (
          <div className="exited"><Icon.power /> {(meta?.agent || "agent")} is not running. Send a message to start it again.</div>
        )}
        {data?.state.queued.map((q) => (
          <div className="msg user" key={q.id}>
            <div className="bubble dim queued" title="Queued — click ✕ to remove">
              {q.text}
              <button className="unqueue" title="Remove from queue" onClick={() => api.unqueue(sessionId, q.id)}><Icon.x /></button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
