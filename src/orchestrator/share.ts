// Phone access: a second listener of the web server, on the local network, that
// answers only a browser holding the secret key from the share link. The key is
// stored in the state folder; a new key ends every phone's access at once.
import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { STATE_DIR } from "./paths.ts";

export const SHARE_PATH = path.join(STATE_DIR, "share.json");
export const SHARE_PORT = 4124;
const COOKIE = "podyum_key";

export type ShareState = { on: boolean; key: string; port: number };
export type ShareLink = { label: string; url: string };

export function readShare(file = SHARE_PATH): ShareState {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<ShareState>;
    if (typeof raw.key === "string" && raw.key.length >= 32) {
      const port = typeof raw.port === "number" && raw.port >= 1024 && raw.port < 65536 ? raw.port : SHARE_PORT;
      return { on: raw.on === true, key: raw.key, port };
    }
  } catch { /* no file yet */ }
  return { on: false, key: newKey(), port: SHARE_PORT };
}

export function writeShare(state: ShareState, file = SHARE_PATH): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
}

export const newKey = (): string => randomBytes(24).toString("base64url");

/** The addresses a phone can reach this machine on: the local network, and Tailscale when it is set up. */
export function shareLinks(state: ShareState, nets = os.networkInterfaces()): ShareLink[] {
  const out: ShareLink[] = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      // Tailscale hands out 100.64.0.0/10.
      const [p, q] = a.address.split(".").map(Number) as [number, number];
      const tailscale = p === 100 && q >= 64 && q <= 127;
      // Networks of virtual machines and containers on this computer: a phone cannot reach them.
      if (!tailscale && /^(bridge|vmnet|vboxnet|docker|veth|utun|llw|awdl|anpi|ap\d)/.test(name)) continue;
      out.push({ label: tailscale ? "Tailscale" : `Local network (${name})`, url: `http://${a.address}:${state.port}/?key=${state.key}` });
    }
  }
  // Tailscale first: it works away from home and its traffic is encrypted.
  return out.sort((a, b) => Number(b.label === "Tailscale") - Number(a.label === "Tailscale"));
}

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function cookieKey(header: string | undefined): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return undefined;
}

/**
 * Let a request to the phone listener through, or answer it here. The link's
 * `?key=` is swapped for a cookie the browser keeps; after that the cookie is
 * the pass. A page from another site cannot call in: its Origin is not this one.
 */
export function shareGate(req: http.IncomingMessage, res: http.ServerResponse, key: string): boolean {
  const url = new URL(req.url || "/", "http://phone");
  const given = url.searchParams.get("key");
  if (given !== null) {
    if (!same(given, key)) return deny(res, 401);
    url.searchParams.delete("key");
    res.writeHead(302, {
      "set-cookie": `${COOKIE}=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
      location: url.pathname + url.search,
      "cache-control": "no-store",
    });
    res.end();
    return false;
  }
  const held = cookieKey(req.headers.cookie);
  if (!held || !same(held, key)) return deny(res, 401);
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${req.headers.host}`) return deny(res, 403);
  return true;
}

function deny(res: http.ServerResponse, status: number): false {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width"><body style="font:15px system-ui;background:#0f1011;color:#e5e5e6;padding:32px">
<h2>Podyum</h2><p>${status === 401 ? "This link has no key, or an old one. Open the newest link or QR code from Settings → Phone on your computer." : "This page may not call Podyum."}</p></body>`);
  return false;
}

/** A QR code of `text` as PNG, drawn by macOS itself. Undefined where that is not available. */
export function qrPng(text: string): Promise<Buffer | undefined> {
  if (process.platform !== "darwin") return Promise.resolve(undefined);
  const dir = mkdtempSync(path.join(os.tmpdir(), "podyum-qr-"));
  const out = path.join(dir, "qr.png");
  const script = `ObjC.import('Cocoa'); ObjC.import('CoreImage');
function run(argv) {
  const f = $.CIFilter.filterWithName('CIQRCodeGenerator');
  f.setValueForKey($(argv[0]).dataUsingEncoding($.NSUTF8StringEncoding), 'inputMessage');
  f.setValueForKey($('M'), 'inputCorrectionLevel');
  const img = f.outputImage.imageByApplyingTransform($.CGAffineTransformMakeScale(8, 8));
  const rep = $.NSBitmapImageRep.alloc.initWithCIImage(img);
  rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $()).writeToFileAtomically(argv[1], true);
}`;
  return new Promise((resolve) => {
    execFile("osascript", ["-l", "JavaScript", "-e", script, text, out], { timeout: 10_000 }, () => {
      try { resolve(existsSync(out) ? readFileSync(out) : undefined); } catch { resolve(undefined); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
}
