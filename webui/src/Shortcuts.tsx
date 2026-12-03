import { useEffect } from "react";
import { useOutside } from "./ui";

export function Shortcuts({ onClose }: { onClose: () => void }) {
  const ref = useOutside(onClose);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  const mod = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl+";
  const rows: [string, string][] = [
    [mod + "K", "Search threads and run commands"],
    [mod + "N", "New thread"],
    [mod + "W", "Close the tab"],
    [mod + "1 to 8", "Go to that tab"],
    [mod + "9", "Go to the last tab"],
    [mod + "F", "Find in this thread"],
    [mod + "/", "Show these shortcuts"],
    ["↑", "Bring back an earlier message, in an empty composer"],
    ["@", "Mention a file"],
    ["/", "Run a slash command of the agent"],
    ["Esc", "Close a menu or this list"],
  ];
  return (
    <div className="ovl">
      <div className="ovlbox keys" ref={ref} role="dialog" aria-label="Keyboard shortcuts">
        <div className="keys-h">Keyboard shortcuts</div>
        {rows.map(([k, d]) => <div key={k} className="keys-r"><kbd>{k}</kbd><span>{d}</span></div>)}
      </div>
    </div>
  );
}
