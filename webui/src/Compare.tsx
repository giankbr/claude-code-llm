import { Tilt } from "./Tilt";
import { useEffect, useState } from "react";
import { api } from "./api";
import type { SessionMeta } from "./api";
import { AgentIcon } from "./agentIcons";
import { useStore } from "./store";

type Stat = { files: number; added: number; removed: number };

export function CompareBar({ meta }: { meta: SessionMeta }) {
  const s = useStore();
  const peers = s.sessions.filter((x) => x.group && x.group === meta.group && !x.archived);
  const [stats, setStats] = useState<Record<string, Stat | null>>({});
  const key = peers.map((p) => `${p.id}:${p.agentState ?? ""}:${p.activeTurn ? 1 : 0}`).join(",");
  useEffect(() => {
    for (const p of peers) {
      api.gitStatus(p.id).then((g) => setStats((m) => ({ ...m, [p.id]: { files: g.files.length, added: g.added, removed: g.removed } })), () => setStats((m) => ({ ...m, [p.id]: null })));
    }
  }, [key]);
  if (peers.length < 2) return null;
  const keep = async (id: string) => {
    try {
      for (const p of peers) if (p.id !== id) await api.flag(p.id, { archived: true });
      s.toast("Kept this one. The others are archived with their worktrees, so you can still open them.");
    } catch (e) {
      s.toast(e instanceof Error ? e.message : "Could not archive the others.");
    }
    s.reload();
  };
  return (
    <div className="cmpbar" role="group" aria-label="Agents working on the same message">
      {peers.map((p) => {
        const st = stats[p.id];
        const busy = p.agentState === "working" || p.activeTurn;
        const state = p.agentState === "blocked" ? "Needs you" : busy ? "Working" : p.status === "exited" ? "Stopped" : "Done";
        const name = s.allAgents.find((a) => a.id === p.agent)?.name ?? p.agent;
        return (
          <Tilt key={p.id} max={6} className={"cmp" + (p.id === meta.id ? " on" : "")}>
            <button className="cmp-main" onClick={() => p.id !== meta.id && s.openSession(p.id)} aria-current={p.id === meta.id}>
              <AgentIcon agent={p.agent} />
              <b>{name}</b>
              <span className={"cmp-st " + (p.agentState === "blocked" ? "warn" : busy ? "run" : "")}>{state}</span>
            </button>
            <div className="cmp-meta">
              <span>{st ? `${st.files} ${st.files === 1 ? "file" : "files"}` : st === null ? "No changes read" : "…"}</span>
              {st && st.files > 0 && <span><em className="add">+{st.added}</em> <em className="del">−{st.removed}</em></span>}
              {p.checks && <span className={"cmp-ck " + p.checks}>{p.checks === "passed" ? "Checks pass" : "Checks fail"}</span>}
            </div>
            {p.id === meta.id && !busy && <button className="btn sm cmp-keep" onClick={() => void keep(p.id)}>Keep this one</button>}
          </Tilt>
        );
      })}
    </div>
  );
}
