// Draws the Podyum app icon (the "P on a podium" mark on a dark rounded square) as a
// 1024px PNG with no dependencies. Run it, then let Tauri cut the sizes:
//   node scripts/make-desktop-icon.mjs && (cd desktop && bunx tauri icon app-icon.png)
import { deflateSync, crc32 } from "node:zlib";
import { writeFileSync } from "node:fs";

const SIZE = 1024;
const out = new URL("../desktop/app-icon.png", import.meta.url);

// macOS icon grid: the tile sits inside a margin, with a continuous-looking corner.
const MARGIN = 100, RADIUS = 186;
const TILE = [0x0f, 0x10, 0x11], EDGE = [0x3e, 0x3f, 0x40], INK = [0xe5, 0xe5, 0xe6];

// The mark from the GUI (path "M9 19V5h4.5a4.5 4.5 0 0 1 0 9H9M5 19h14" in a 24 box), scaled into the tile.
const box = SIZE - 2 * MARGIN, pad = box * 0.21, unit = (box - 2 * pad) / 14;
const pt = (x, y) => [MARGIN + pad + (x - 5) * unit, MARGIN + pad + (y - 5) * unit];
const bowl = Array.from({ length: 33 }, (_, i) => {
  const a = -Math.PI / 2 + (Math.PI * i) / 32;
  return pt(13.5 + 4.5 * Math.cos(a), 9.5 + 4.5 * Math.sin(a));
});
// Strokes: the stem and bowl of the "P", then the podium it stands on.
const strokes = [[pt(9, 19), pt(9, 5), ...bowl, pt(9, 14)], [pt(5, 19), pt(19, 19)]];
const STROKE = unit * 1.7;

function distToSegment(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
// Signed distance to the rounded tile (negative inside).
function tileDistance(x, y) {
  const half = box / 2, cx = SIZE / 2, cy = SIZE / 2;
  const qx = Math.abs(x - cx) - (half - RADIUS), qy = Math.abs(y - cy) - (half - RADIUS);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - RADIUS;
}
const cover = (d) => Math.max(0, Math.min(1, 0.5 - d)); // 1px anti-aliased edge
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

const row = SIZE * 4 + 1;
const raw = Buffer.alloc(row * SIZE);
for (let y = 0; y < SIZE; y++) {
  raw[y * row] = 0; // filter: none
  for (let x = 0; x < SIZE; x++) {
    const px = x + 0.5, py = y + 0.5;
    const d = tileDistance(px, py);
    const alpha = cover(d);
    let rgb = mix(TILE, EDGE, cover(Math.abs(d + 1.5) - 1.5)); // hairline just inside the edge
    let mark = Infinity;
    for (const points of strokes) for (let i = 0; i < points.length - 1; i++) mark = Math.min(mark, distToSegment(px, py, points[i], points[i + 1]));
    rgb = mix(rgb, INK, cover(mark - STROKE / 2));
    const o = y * row + 1 + x * 4;
    raw[o] = Math.round(rgb[0]); raw[o + 1] = Math.round(rgb[1]); raw[o + 2] = Math.round(rgb[2]);
    raw[o + 3] = Math.round(alpha * 255);
  }
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4); sum.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, sum]);
}
const header = Buffer.alloc(13);
header.writeUInt32BE(SIZE, 0); header.writeUInt32BE(SIZE, 4);
header[8] = 8; header[9] = 6; // 8-bit RGBA
writeFileSync(out, Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0)),
]));
console.log("wrote", out.pathname);
