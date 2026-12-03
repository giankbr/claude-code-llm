import { useLayoutEffect, useRef, useState } from "react";
import { api } from "./api";
import type { AgentInfo, ThreadState } from "./api";
import { Dropdown, Icon } from "./ui";

export function Composer(props: {
  mode: "launch" | "thread";
  agents?: AgentInfo[];
  agentId?: string;
  onAgent?: (id: string) => void;
  folderLabel?: string;
  onHome?: () => void;
  onPickFolder?: () => void;
  state?: ThreadState;
  sessionId?: string | null;
  exited?: boolean;
  onSend: (text: string) => void;
  onStop?: () => void;
}) {
  const [text, setText] = useState("");
  const ta = useRef<HTMLTextAreaElement>(null);
  const activeTurn = props.state?.activeTurn ?? false;

  useLayoutEffect(() => {
    const el = ta.current; if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.4) + "px";
  }, [text]);

  const submit = () => {
    const t = text.trim();
    if (!t) return;
    props.onSend(t);
    setText("");
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
  };

  const agent = props.agents?.find((a) => a.id === props.agentId);
  const configPills = (props.state?.configOptions ?? []).filter((c) => c.category === "model" || c.category === "mode" || c.category === "thought_level" || !c.category);

  return (
    <div className="foot">
      <div className="cwrap">
        <div className="cbox">
          <textarea
            ref={ta}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
            placeholder={props.mode === "launch" ? "Ask anything…  The first message starts the thread" : "Ask anything…  (/ for commands, @ for files)"}
            rows={props.mode === "launch" ? 2 : 1}
          />
          <div className="ctray">
            <button className="pill" title="Attach"><Icon.plus /></button>
            {props.mode === "launch" && props.agents && (
              <Dropdown
                trigger={(o) => <button className="pill"><Icon.spark /><span>{agent?.name ?? "Agent"}</span><Icon.chevron className={o ? "flip" : ""} /></button>}
                items={props.agents.map((a) => ({ label: a.name, sub: a.available ? undefined : (a.reason || "unavailable"), on: a.id === props.agentId, onClick: () => props.onAgent?.(a.id) }))}
              />
            )}
            {props.mode === "thread" && configPills.map((c) => (
              <Dropdown
                key={c.id}
                trigger={(o) => <button className="pill"><span className="k">{c.name}:</span><span>{c.options.find((x) => x.value === c.currentValue)?.name ?? c.currentValue}</span><Icon.chevron className={o ? "flip" : ""} /></button>}
                items={c.options.map((x) => ({ label: x.name, sub: x.description, on: x.value === c.currentValue, onClick: () => props.sessionId && api.config(props.sessionId, c.id, x.value) }))}
              />
            ))}
            <div className="sp" />
            {activeTurn ? (
              <button className="send" onClick={props.onStop} title="Stop" style={{ background: "var(--muted)", color: "var(--fg)" }}>
                <span style={{ width: 11, height: 11, background: "currentColor", borderRadius: 2 }} />
              </button>
            ) : (
              <button className="send" onClick={submit} disabled={!text.trim()} title="Send"><Icon.up /></button>
            )}
          </div>
        </div>
      </div>
      {props.mode === "launch" && (
        <div className="cmeta">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><Icon.folder /> {props.folderLabel ?? "Home folder"}</span>
          <div className="sp" />
          <button className="mbtn" onClick={props.onHome}>Home folder</button>
          <button className="mbtn" onClick={props.onPickFolder}><Icon.folder /> Choose folder</button>
        </div>
      )}
    </div>
  );
}
