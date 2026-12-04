import { useEffect, useRef } from "react";

const RAMP = " ·.:-=+*";
const FONT = 13;
const CELL_W = 8.5;
const CELL_H = 15;

export function AsciiField() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    const box = canvas?.parentElement;
    if (!canvas || !ctx || !box) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let w = 0, h = 0, cols = 0, rows = 0, raf = 0, last = 0;
    let color = "#888";

    const readColor = () => { color = getComputedStyle(document.documentElement).getPropertyValue("--mfg").trim() || color; };
    const resize = () => {
      w = box.clientWidth; h = box.clientHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
      cols = Math.ceil(w / CELL_W) + 1; rows = Math.ceil(h / CELL_H) + 1;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = `${FONT}px ui-monospace, "SF Mono", Menlo, monospace`;
      ctx.textBaseline = "top";
    };
    const frame = (t: number) => {
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = color;
      const k = t * 0.00035;
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const v = 0.5 + 0.26 * Math.sin(x * 0.14 + k * 1.6) * Math.cos(y * 0.22 - k) + 0.2 * Math.sin((x + y * 1.5) * 0.08 + k * 2.1) + 0.12 * Math.sin(x * 0.4 - y * 0.3 - k * 1.3);
          const i = Math.min(RAMP.length - 1, Math.floor((Math.max(0, v - 0.52) / 0.48) * RAMP.length));
          if (i > 0) ctx.fillText(RAMP[i]!, x * CELL_W, y * CELL_H);
        }
      }
    };
    const loop = (now: number) => {
      if (now - last > 70) { last = now; frame(now); }
      raf = requestAnimationFrame(loop);
    };
    const start = () => { if (!raf && !reduce.matches && !document.hidden) raf = requestAnimationFrame(loop); };
    const stop = () => { if (raf) cancelAnimationFrame(raf); raf = 0; };

    readColor(); resize();
    if (reduce.matches) frame(0); else start();
    const ro = new ResizeObserver(() => { resize(); if (reduce.matches) frame(0); });
    ro.observe(box);
    const themeObs = new MutationObserver(() => { readColor(); if (reduce.matches) frame(0); });
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const onVis = () => (document.hidden ? stop() : start());
    document.addEventListener("visibilitychange", onVis);
    return () => { stop(); ro.disconnect(); themeObs.disconnect(); document.removeEventListener("visibilitychange", onVis); };
  }, []);

  return <canvas ref={ref} className="ascii-field" aria-hidden />;
}
