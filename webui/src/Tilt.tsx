import { useEffect, useRef, type ReactNode } from "react";

const STIFFNESS = 120;
const DAMPING = 16;

export function Tilt({ children, max = 8, className = "" }: { children: ReactNode; max?: number; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const glareRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const el = ref.current;
    const glare = glareRef.current;
    if (!el || !glare) return;
    const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const target = { x: 0, y: 0, gx: 0.5, gy: 0.5, o: 0 };
    const pos = { ...target };
    const vel = { x: 0, y: 0, gx: 0, gy: 0, o: 0 };
    let raf = 0;
    let last = 0;
    let rect: { left: number; top: number; width: number; height: number } | null = null;
    const measure = () => {
      const b = el.getBoundingClientRect();
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      return { left: b.left + b.width / 2 - w / 2, top: b.top + b.height / 2 - h / 2, width: w, height: h };
    };
    const apply = () => {
      el.style.transform = `perspective(700px) rotateX(${pos.y.toFixed(3)}deg) rotateY(${pos.x.toFixed(3)}deg)`;
      glare.style.opacity = pos.o.toFixed(3);
      glare.style.transform = `translate(${((pos.gx - 0.5) * 50).toFixed(2)}%, ${((pos.gy - 0.5) * 50).toFixed(2)}%)`;
    };
    const frame = (now: number) => {
      const dt = Math.min(0.032, (now - (last || now)) / 1000) || 1 / 60;
      last = now;
      let moving = false;
      for (const k of Object.keys(target) as (keyof typeof target)[]) {
        const force = (target[k] - pos[k]) * STIFFNESS - vel[k] * DAMPING;
        vel[k] += force * dt;
        pos[k] += vel[k] * dt;
        if (Math.abs(target[k] - pos[k]) > 0.001 || Math.abs(vel[k]) > 0.001) moving = true;
      }
      apply();
      if (moving) raf = requestAnimationFrame(frame);
      else { raf = 0; last = 0; }
    };
    const kick = () => { if (!raf) raf = requestAnimationFrame(frame); };
    const onMove = (e: PointerEvent) => {
      if (!fine.matches || reduce.matches || e.pointerType === "touch") return;
      const r = (rect ??= measure());
      const px = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      const py = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
      target.x = (px - 0.5) * max;
      target.y = (0.5 - py) * max;
      target.gx = px;
      target.gy = py;
      target.o = 1;
      el.dataset.tilting = "true";
      kick();
    };
    const onEnter = () => { rect = measure(); };
    const onScroll = () => { rect = null; };
    const onLeave = () => {
      rect = null;
      target.x = 0;
      target.y = 0;
      target.o = 0;
      delete el.dataset.tilting;
      kick();
    };
    el.addEventListener("pointerenter", onEnter);
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerleave", onLeave);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("pointerenter", onEnter);
      window.removeEventListener("scroll", onScroll, { capture: true });
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", onLeave);
    };
  }, [max]);

  return (
    <div ref={ref} className={`tilt ${className}`}>
      {children}
      <span className="tilt-clip" aria-hidden><span ref={glareRef} className="tilt-glare" /></span>
    </div>
  );
}
