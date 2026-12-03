import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useStore } from "./store";
import { Terminal } from "./Terminal";
import { Icon } from "./ui";

export function TerminalDrawer({ threadId, onClose }: { threadId: string; onClose: () => void }) {
  const s = useStore();
  const storeTerms = s.sessions.filter((m) => m.attachedTo === threadId && m.status !== "exited").map((m) => m.id);
  const [ids, setIds] = useState<string[]>([]);
  const [active, setActive] = useState("");
  const ensured = useRef(false);

  // merge any terminals the daemon already knows about for this thread
  useEffect(() => {
    setIds((prev) => [...new Set([...prev, ...storeTerms])]);
  }, [storeTerms.join(",")]);

  // on open, make sure there is at least one terminal
  useEffect(() => {
    if (ensured.current) return;
    ensured.current = true;
    if (storeTerms.length) { setActive(storeTerms[0]); setIds((p) => [...new Set([...p, ...storeTerms])]); }
    else api.terminal(threadId).then((m) => { setIds((p) => [...new Set([...p, m.id])]); setActive(m.id); }).catch(() => {});
  }, [threadId]);

  useEffect(() => { if (!active || !ids.includes(active)) { if (ids.length) setActive(ids[ids.length - 1]); } }, [ids, active]);

  const addTerm = () => api.terminalNew(threadId).then((m) => { setIds((p) => [...new Set([...p, m.id])]); setActive(m.id); s.reload(); }).catch(() => {});
  const closeTerm = (id: string) => {
    setIds((p) => p.filter((x) => x !== id));
    api.kill(id).then(() => api.remove(id)).catch(() => {}).finally(() => s.reload());
  };

  return (
    <div className="termdrawer">
      <div className="termbar">
        <Icon.terminal />
        {ids.map((id, i) => (
          <button key={id} className={"tab" + (id === active ? " sel" : "")} onClick={() => setActive(id)}>
            <span className="nm">Terminal {i + 1}</span>
            <span className="x" onClick={(e) => { e.stopPropagation(); closeTerm(id); }}><Icon.x /></span>
          </button>
        ))}
        <button className="iconbtn" title="New terminal" onClick={addTerm}><Icon.plus /></button>
        <div className="grow" />
        <button className="iconbtn" title="Close terminal" onClick={onClose}><Icon.x /></button>
      </div>
      <div className="termhost">
        {ids.map((id) => <Terminal key={id} id={id} active={id === active} />)}
        {ids.length === 0 && <div className="notice" style={{ padding: 14 }}>Starting a shell…</div>}
      </div>
    </div>
  );
}
