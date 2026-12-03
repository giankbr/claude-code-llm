import { useEffect, useState } from "react";
import { api, uiPrefs } from "./api";
import { useStore } from "./store";
import type { AgentInfo } from "./api";
import { Composer } from "./Composer";
import { Mark, Icon, useOutside } from "./ui";

function basename(p: string) { return p.replace(/\/+$/, "").split("/").pop() || p; }

function FolderPicker({ onClose, onPick }: { onClose: () => void; onPick: (path: string) => void }) {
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

// Starter prompts under the composer; a click drops the prompt into the box.
const SUGGESTIONS = [
  { title: "Find the next best task", desc: "Look across the recent project work and current repo state.", prompt: "Look across the recent work and the current state of this repo, then tell me the next best task to pick up and why." },
  { title: "Do a focused quality pass", desc: "Audit this project for the most likely rough edge from recent work.", prompt: "Audit this project for the most likely rough edge left by recent work. Show me what you found before changing anything." },
  { title: "Prepare a project handoff", desc: "Summarize what matters in this project right now.", prompt: "Summarize what matters in this project right now: what it does, what changed recently, what is unfinished, and how to run and test it." },
];

export function Launch({ agents, defaultAgent, onSend }: { agents: AgentInfo[]; defaultAgent?: string; onSend: (text: string, agent: string, cwd?: string, worktree?: boolean) => void }) {
  const [agent, setAgent] = useState("");
  const [cwd, setCwd] = useState<string | undefined>(undefined);
  const [picking, setPicking] = useState(false);
  const [worktree, setWorktree] = useState(false);
  const [preset, setPreset] = useState<{ text: string; n: number } | undefined>(undefined);
  const showCards = uiPrefs(useStore().settings).suggestions;

  useEffect(() => {
    if (agent) return;
    const avail = agents.filter((a) => a.available);
    const pick = defaultAgent && agents.some((a) => a.id === defaultAgent) ? defaultAgent : (avail[0]?.id || agents[0]?.id || "");
    if (pick) setAgent(pick);
  }, [agents, defaultAgent, agent]);

  return (
    <div className="launchwrap">
      <div className="glow"><i /></div>
      <div className="launch">
        <div className="bigmark"><Mark size={52} /></div>
        <h1>What should we work on?</h1>
        <Composer
          mode="launch"
          agents={agents}
          agentId={agent}
          onAgent={setAgent}
          folderLabel={cwd ? basename(cwd) : "Home folder"}
          onHome={() => setCwd(undefined)}
          onPickFolder={() => setPicking(true)}
          worktree={worktree}
          onWorktree={setWorktree}
          preset={preset}
          onSend={(text) => agent && onSend(text, agent, cwd, worktree)}
        />
        {showCards && <div className="sugg">
          {SUGGESTIONS.map((g) => (
            <button key={g.title} onClick={() => setPreset({ text: g.prompt, n: Date.now() })}>
              <b>{g.title}</b>
              <span>{g.desc}</span>
            </button>
          ))}
        </div>}
      </div>
      {picking && <FolderPicker onClose={() => setPicking(false)} onPick={(p) => { setCwd(p); setPicking(false); }} />}
    </div>
  );
}
