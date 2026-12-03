import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Icon } from "./icons";

// The mark: a "P" standing on its podium.
export function Mark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="var(--logo)" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 19V5h4.5a4.5 4.5 0 0 1 0 9H9M5 19h14" />
    </svg>
  );
}

export type MenuItem = { label: string; sub?: string; icon?: ReactNode; on?: boolean; disabled?: boolean; onClick: () => void } | "sep";

// A click-to-open dropdown anchored under its trigger.
export function Dropdown({ trigger, items, align = "left", width }: { trigger: (open: boolean) => ReactNode; items: MenuItem[]; align?: "left" | "right"; width?: number }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // Keep the menu inside the window: nudge it sideways when it would cross an edge, and re-check on resize.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const el = menu.current; if (!el) return;
      el.style.transform = "";
      const r = el.getBoundingClientRect(), pad = 8;
      let dx = 0;
      if (r.right > window.innerWidth - pad) dx = window.innerWidth - pad - r.right;
      if (r.left + dx < pad) dx = pad - r.left;
      if (dx) el.style.transform = `translateX(${Math.round(dx)}px)`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, items.length]);
  return (
    <div ref={wrap} style={{ position: "relative", display: "inline-flex" }}>
      <span onClick={() => setOpen((v) => !v)} style={{ display: "inline-flex" }}>{trigger(open)}</span>
      {open && (
        <>
          <div className="scrim" onClick={() => setOpen(false)} />
          <div ref={menu} className="menu" style={{ bottom: "calc(100% + 6px)", [align]: 0, minWidth: width } as React.CSSProperties}>
            {items.map((it, i) => it === "sep" ? <div className="sep" key={i} /> : (
              <button key={i} className={(it.on ? "on" : "") + (it.sub ? " two" : "")} disabled={it.disabled} title={it.sub} onClick={() => { it.onClick(); setOpen(false); }}>
                {it.icon}
                <span className="lbl"><span>{it.label}</span>{it.sub && <span className="sub">{it.sub}</span>}</span>
                {it.on && <Icon.check className="tick" />}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// Close helper for custom popovers.
export function useOutside(onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("mousedown", h);
    document.addEventListener("keydown", k);
    return () => { document.removeEventListener("mousedown", h); document.removeEventListener("keydown", k); };
  }, [onClose]);
  return ref;
}

export { Icon };
