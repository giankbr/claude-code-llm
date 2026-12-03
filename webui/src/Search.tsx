import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useStore } from "./store";
import { Icon, useOutside } from "./ui";

type Match = { id: string; itemId: string; role: string; snippet: string };

/** Something the palette can do besides opening a search match. */
export type Command = { label: string; hint?: string; run: () => void };

export function SearchOverlay({ onClose, commands = [] }: { onClose: () => void; commands?: Command[] }) {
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
  // Commands come first: all of them before anything is typed, then those whose name has every typed word.
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const cmds = commands.filter((c) => words.every((w) => c.label.toLowerCase().includes(w)));
  const total = cmds.length + matches.length;
  const runSel = () => {
    const c = cmds[sel];
    if (c) { onClose(); c.run(); }
    else if (matches[sel - cmds.length]) open(matches[sel - cmds.length]);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setSel((i) => Math.min(i + 1, total - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter" && total) { e.preventDefault(); runSel(); }
    else if (e.key === "Escape") { e.preventDefault(); onClose(); }
  };

  return (
    <div className="ovl">
      <div className="ovlbox" ref={ref}>
        <div className="search">
          <Icon.search />
          <input ref={inp} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} placeholder="Search threads, messages and commands…" />
        </div>
        <div className="results">
          {cmds.map((c, i) => (
            <button key={c.label} className={"ores cmd" + (i === sel ? " on" : "")} onMouseEnter={() => setSel(i)} onClick={() => { onClose(); c.run(); }}>
              <span className="t"><Icon.chevron style={{ transform: "rotate(-90deg)" }} /> {c.label} {c.hint && <span className="sn" style={{ marginLeft: "auto" }}>{c.hint}</span>}</span>
            </button>
          ))}
          {q.trim().length >= 2 && total === 0 && <div className="notice" style={{ padding: 12 }}>No matches.</div>}
          {q.trim().length < 2 && !cmds.length && <div className="notice" style={{ padding: 12 }}>Type at least two characters.</div>}
          {matches.map((m, i) => (
            <button key={m.id + m.itemId} className={"ores" + (i + cmds.length === sel ? " on" : "")} onMouseEnter={() => setSel(i + cmds.length)} onClick={() => open(m)}>
              <span className="t"><Icon.spark /> {titleOf(m.id)} <span className="sn" style={{ marginLeft: "auto" }}>{m.role}</span></span>
              <span className="sn">{m.snippet}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
