import { AsciiField } from "./AsciiField";
import { useEffect, useState } from "react";
import { api } from "./api";
import type { AgentInfo, PromptImage } from "./api";
import { Composer } from "./Composer";
import { Mark, Icon, useOutside } from "./ui";

function basename(p: string) { return p.replace(/\/+$/, "").split("/").pop() || p; }

export function FolderPicker({ onClose, onPick }: { onClose: () => void; onPick: (path: string) => void }) {
  const [cur, setCur] = useState<{ path: string; parent: string | null; home: string; repo: boolean; entries: { name: string; path: string; repo: boolean }[] } | null>(null);
  const ref = useOutside(onClose);
  const go = (path?: string) => api.browse(path).then(setCur).catch(() => {});
  useEffect(() => { go(); }, []);
  if (!cur) return null;
  return (
    <div className="scrim" style={{ zIndex: 70, display: "grid", placeItems: "center", background: "var(--scrim, rgba(0,0,0,.45))" }}>
      <div ref={ref} style={{ width: 460, maxHeight: "70vh", background: "var(--popover)", border: "1px solid var(--popover-edge)", borderRadius: 12, boxShadow: "var(--shadow-pop)", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <div style={{ padding: "12px 14px", borderBottom: "1px solid var(--border)", display: "flex", alignItems: "center", gap: 8 }}>
          <Icon.folder />
          <span style={{ flex: 1, fontFamily: "var(--fmono)", fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", direction: "rtl", textAlign: "left" }}>{cur.path}</span>
          {cur.parent && <button className="pill" onClick={() => go(cur.parent!)}>Up</button>}
        </div>
        <div style={{ overflow: "auto", padding: 6 }}>
          {cur.entries.length === 0 && <div className="notice" style={{ padding: 12 }}>No subfolders.</div>}
          {cur.entries.map((e) => (
            <button key={e.path} className="trow" onDoubleClick={() => go(e.path)} onClick={() => go(e.path)}>
              <span className="mark"><Icon.folder /></span>
              <span className="nm">{e.name}</span>
              {e.repo && <span className="meta">git</span>}
            </button>
          ))}
        </div>
        <div style={{ padding: 12, borderTop: "1px solid var(--border)", display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button className="pill" onClick={onClose}>Cancel</button>
          <button className="send" style={{ width: "auto", padding: "0 14px", fontSize: 13 }} onClick={() => onPick(cur.path)}>Use this folder</button>
        </div>
      </div>
    </div>
  );
}

export function Launch({ agents, defaultAgent, plan, onPlan, onSend }: { agents: AgentInfo[]; defaultAgent?: string; plan: boolean; onPlan: (v: boolean) => void; onSend: (text: string, agent: string, cwd?: string, worktree?: boolean, images?: PromptImage[], also?: string[]) => void }) {
  const [agent, setAgent] = useState("");
  const [cwd, setCwd] = useState<string | undefined>(undefined);
  const [picking, setPicking] = useState(false);
  const [worktree, setWorktree] = useState(false);
  const [also, setAlso] = useState<string[]>([]);

  useEffect(() => {
    if (agent) return;
    const avail = agents.filter((a) => a.available && a.transport === "acp");
    const pick = defaultAgent && agents.some((a) => a.id === defaultAgent) ? defaultAgent : (avail[0]?.id || agents[0]?.id || "");
    if (pick) setAgent(pick);
  }, [agents, defaultAgent, agent]);

  return (
    <div className="launchwrap">
      <div className="glow ascii"><AsciiField /></div>
      <div className="launch">
        <div className="bigmark"><Mark size={52} /></div>
        <h1>What should we work on?</h1>
        <Composer
          mode="launch"
          agents={agents.filter((a) => a.transport === "acp")}
          agentId={agent}
          onAgent={setAgent}
          folderLabel={cwd ? basename(cwd) : "Home folder"}
          onHome={() => setCwd(undefined)}
          onPickFolder={() => setPicking(true)}
          worktree={worktree}
          onWorktree={setWorktree}
          also={also}
          onAlso={setAlso}
          plan={plan}
          onPlan={onPlan}
          onSend={(text, _files, images) => agent && onSend(text, agent, cwd, worktree, images, also.length ? also : undefined)}
        />
      </div>
      {picking && <FolderPicker onClose={() => setPicking(false)} onPick={(p) => { setCwd(p); setPicking(false); }} />}
    </div>
  );
}
