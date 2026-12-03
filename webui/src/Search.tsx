import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useStore } from "./store";
import { Icon, useOutside } from "./ui";

type Match = { id: string; itemId: string; role: string; snippet: string };

export function SearchOverlay({ onClose }: { onClose: () => void }) {
  const s = useStore();
  const [q, setQ] = useState("");
  const [matches, setMatches] = useState<Match[]>([]);
  const [sel, setSel] = useState(0);
  const ref = useOutside(onClose);
  const inp = useRef<HTMLInputElement>(null);

  useEffect(() => { inp.current?.focus(); }, []);
  useEffect(() => {
    const t = setTimeout(() => {
      const query = q.trim();
      if (query.length < 2) { setMatches([]); return; }
      api.search(query).then((r) => { setMatches(r.matches); setSel(0); }).catch(() => setMatches([]));
    }, 180);
    return () => clearTimeout(t);
  }, [q]);

  const titleOf = (id: string) => { const m = s.sessions.find((x) => x.id === id); return m?.name || m?.title || "Thread"; };
  const open = (m: Match) => { s.openSession(m.id); onClose(); };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setSel((i) => Math.min(i + 1, matches.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter" && matches[sel]) { e.preventDefault(); open(matches[sel]); }
  };

  return (
    <div className="ovl">
      <div className="ovlbox" ref={ref}>
        <div className="search">
          <Icon.search />
          <input ref={inp} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} placeholder="Search threads and messages…" />
        </div>
        <div className="results">
          {q.trim().length >= 2 && matches.length === 0 && <div className="notice" style={{ padding: 12 }}>No matches.</div>}
          {q.trim().length < 2 && <div className="notice" style={{ padding: 12 }}>Type at least two characters.</div>}
          {matches.map((m, i) => (
            <button key={m.id + m.itemId} className={"ores" + (i === sel ? " on" : "")} onMouseEnter={() => setSel(i)} onClick={() => open(m)}>
              <span className="t"><Icon.spark className="agentmark" /> {titleOf(m.id)} <span className="sn" style={{ marginLeft: "auto" }}>{m.role}</span></span>
              <span className="sn">{m.snippet}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
