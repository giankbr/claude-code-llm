export type DiffLine = { t: " " | "+" | "-" | "@"; s: string };

const CELLS = 4_000_000;

export function lineDiff(oldText: string, newText: string, context = 3): { lines: DiffLine[]; added: number; removed: number } {
  const a = oldText ? oldText.split("\n") : [];
  const b = newText ? newText.split("\n") : [];
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const x = a.slice(pre, a.length - suf);
  const y = b.slice(pre, b.length - suf);
  const mid: DiffLine[] = [];
  if (x.length * y.length > CELLS) {
    for (const s of x) mid.push({ t: "-", s });
    for (const s of y) mid.push({ t: "+", s });
  } else {
    const w = y.length + 1;
    const dp = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        dp[i * w + j] = x[i] === y[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
      }
    }
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { mid.push({ t: " ", s: x[i]! }); i++; j++; }
      else if (j < y.length && (i >= x.length || dp[i * w + j + 1]! >= dp[(i + 1) * w + j]!)) { mid.push({ t: "+", s: y[j]! }); j++; }
      else { mid.push({ t: "-", s: x[i]! }); i++; }
    }
  }
  const all: DiffLine[] = [...a.slice(0, pre).map((s) => ({ t: " " as const, s })), ...mid, ...a.slice(a.length - suf).map((s) => ({ t: " " as const, s }))];
  let added = 0, removed = 0;
  const keep = new Array<boolean>(all.length).fill(false);
  all.forEach((l, k) => {
    if (l.t === " ") return;
    if (l.t === "+") added++; else removed++;
    for (let d = Math.max(0, k - context); d <= Math.min(all.length - 1, k + context); d++) keep[d] = true;
  });
  const lines: DiffLine[] = [];
  let gap = false;
  all.forEach((l, k) => {
    if (!keep[k]) { gap = true; return; }
    if (gap && lines.length) lines.push({ t: "@", s: "…" });
    gap = false;
    lines.push(l);
  });
  return { lines, added, removed };
}
