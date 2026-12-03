import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useStore } from "./store";
import { Terminal } from "./Terminal";
import { Icon } from "./ui";

// With a thread the shells belong to it (and open in its folder); without one they are free-standing shells in the home folder.
export function TerminalDrawer({ threadId, onClose }: { threadId?: string; onClose: () => void }) {
  const s = useStore();
  const storeTerms = s.sessions.filter((m) => (threadId ? m.attachedTo === threadId : m.transport === "pty" && !m.attachedTo) && m.status !== "exited").map((m) => m.id);
  const [ids, setIds] = useState<string[]>([]);
  const [active, setActive] = useState("");
  const ensured = useRef(false);
  const open = (fresh: boolean) => threadId ? (fresh ? api.terminalNew(threadId) : api.terminal(threadId)) : api.spawn({ agent: "bash" });

  // merge any terminals the daemon already knows about for this thread
  useEffect(() => {
    setIds((prev) => [...new Set([...prev, ...storeTerms])]);
  }, [storeTerms.join(",")]);

  // on open, make sure there is at least one terminal
  useEffect(() => {
    if (ensured.current) return;
    ensured.current = true;
    if (storeTerms.length) { setActive(storeTerms[0]); setIds((p) => [...new Set([...p, ...storeTerms])]); }
    else open(false).then((m) => { setIds((p) => [...new Set([...p, m.id])]); setActive(m.id); }).catch(() => {});
  }, [threadId]);

  useEffect(() => { if (!active || !ids.includes(active)) { if (ids.length) setActive(ids[ids.length - 1]); } }, [ids, active]);

  const addTerm = () => open(true).then((m) => { setIds((p) => [...new Set([...p, m.id])]); setActive(m.id); s.reload(); }).catch(() => {});
  const closeTerm = (id: string) => {
    setIds((p) => p.filter((x) => x !== id));
    api.kill(id).then(() => api.remove(id)).catch(() => {}).finally(() => s.reload());
  };

  // Drag the top edge to resize; the height is remembered for next time.
  const [height, setHeight] = useState(() => Number(localStorage.getItem("maestro.termHeight")) || 300);
  const [drag, setDrag] = useState(false);
  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const y0 = e.clientY, h0 = height;
    let last = h0;
    setDrag(true);
    const move = (ev: PointerEvent) => { last = Math.max(140, Math.min(window.innerHeight * 0.8, h0 + (y0 - ev.clientY))); setHeight(last); };
    const up = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      setDrag(false); localStorage.setItem("maestro.termHeight", String(Math.round(last)));
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  };

  return (
    <div className="termdrawer" style={{ height }}>
      <div className={"termgrip" + (drag ? " drag" : "")} onPointerDown={startDrag} title="Drag to resize" />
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
