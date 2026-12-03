import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const proxies = new Map<string, Promise<number>>();
const proxyPorts = new Set<number>();
export const PROXY_FIRST = 47100;
export const PROXY_LAST = 47199;
const DROP = new Set(["x-frame-options", "content-security-policy", "content-security-policy-report-only"]);

export function validPort(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error("Pick a port from 1024 to 65535.");
  return n;
}

export function frameHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && !DROP.has(k.toLowerCase())) out[k] = v;
  return out;
}

export type PreviewTarget = { kind: "port"; port: number } | { kind: "web"; origin: string } | { kind: "dir"; dir: string };

const keyOf = (t: PreviewTarget) => t.kind === "port" ? `port:${t.port}` : t.kind === "web" ? `web:${t.origin}` : `dir:${t.dir}`;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf", ".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav",
  ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8", ".xml": "application/xml", ".pdf": "application/pdf", ".wasm": "application/wasm",
};

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function fileFor(root: string, urlPath: string): string | null {
  let rel: string;
  try { rel = decodeURIComponent(urlPath.split(/[?#]/)[0] || "/"); } catch { return null; }
  const full = path.resolve(root, "." + path.posix.normalize("/" + rel));
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

function serveDir(root: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  const full = fileFor(root, req.url || "/");
  const fail = (code: number, msg: string) => { res.writeHead(code, { "content-type": "text/plain; charset=utf-8" }); res.end(msg); };
  if (!full) return fail(403, "Outside the folder.");
  let st: fs.Stats;
  try { st = fs.statSync(full); } catch { return fail(404, "Not found."); }
  if (st.isDirectory()) {
    const index = path.join(full, "index.html");
    if (fs.existsSync(index)) { res.writeHead(200, { "content-type": TYPES[".html"], "cache-control": "no-store" }); fs.createReadStream(index).pipe(res); return; }
    const base = (req.url || "/").split(/[?#]/)[0]!.replace(/\/?$/, "/");
    const names = fs.readdirSync(full, { withFileTypes: true }).filter((d) => !d.name.startsWith(".")).sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
    const rows = names.map((d) => `<li><a href="${base}${encodeURIComponent(d.name)}${d.isDirectory() ? "/" : ""}">${esc(d.name)}${d.isDirectory() ? "/" : ""}</a></li>`).join("");
    res.writeHead(200, { "content-type": TYPES[".html"] });
    res.end(`<body style="font:14px system-ui;padding:16px 24px;color:#ddd;background:#111"><h3>${esc(full)}</h3><ul style="line-height:1.8">${rows || "<li>Empty folder</li>"}</ul><style>a{color:#8ab4ff}</style></body>`);
    return;
  }
  res.writeHead(200, { "content-type": TYPES[path.extname(full).toLowerCase()] ?? "application/octet-stream", "content-length": st.size, "cache-control": "no-store" });
  if (req.method === "HEAD") { res.end(); return; }
  fs.createReadStream(full).pipe(res);
}

export function webHeaders(headers: http.IncomingHttpHeaders, origin: string): http.OutgoingHttpHeaders {
  const out = frameHeaders(headers);
  const loc = out["location"];
  if (typeof loc === "string" && loc.startsWith(origin)) out["location"] = loc.slice(origin.length) || "/";
  const cookies = out["set-cookie"];
  if (Array.isArray(cookies)) out["set-cookie"] = cookies.map((c) => c.replace(/;\s*secure/gi, "").replace(/;\s*domain=[^;]*/gi, "").replace(/;\s*samesite=none/gi, "; SameSite=Lax"));
  delete out["strict-transport-security"];
  return out;
}

function forward(t: Exclude<PreviewTarget, { kind: "dir" }>, req: http.IncomingMessage, res: http.ServerResponse): void {
  const web = t.kind === "web" ? new URL(t.origin) : null;
  const headers: http.OutgoingHttpHeaders = { ...req.headers, host: web ? web.host : `localhost:${(t as { port: number }).port}` };
  if (web) {
    for (const k of ["origin", "referer"] as const) {
      const v = req.headers[k];
      if (typeof v === "string") headers[k] = v.replace(/^http:\/\/127\.0\.0\.1:\d+/, t.kind === "web" ? t.origin : "");
    }
  }
  const opts = { method: req.method, path: req.url, headers };
  const onRes = (r: http.IncomingMessage) => {
    res.writeHead(r.statusCode ?? 502, t.kind === "web" ? webHeaders(r.headers, t.origin) : frameHeaders(r.headers));
    r.pipe(res);
  };
  const up = web
    ? (web.protocol === "https:" ? https : http).request({ ...opts, host: web.hostname, port: web.port || undefined, servername: web.hostname }, onRes)
    : http.request({ ...opts, host: "127.0.0.1", port: (t as { port: number }).port }, onRes);
  up.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/html; charset=utf-8" });
    res.end(`<body style="font:14px system-ui;color:#999;background:#111;display:grid;place-items:center;height:90vh">${web ? `Could not reach ${esc(web.host)}.` : `Nothing answers on port ${(t as { port: number }).port}. Start the dev server, then reload.`}</body>`);
  });
  req.pipe(up);
}

export function previewProxy(target: number | PreviewTarget, own: number[] = []): Promise<number> {
  const t: PreviewTarget = typeof target === "number" ? { kind: "port", port: target } : target;
  if (t.kind === "port" && own.includes(t.port)) return Promise.reject(new Error("That port is Podyum itself."));
  const key = keyOf(t);
  const hit = proxies.get(key);
  if (hit) return hit;
  const started = new Promise<number>((resolve, reject) => {
    const server = http.createServer((req, res) => t.kind === "dir" ? serveDir(t.dir, req, res) : forward(t, req, res));
    if (t.kind === "port") server.on("upgrade", (req, socket, head) => {
      const up = net.connect(t.port, "127.0.0.1", () => {
        const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i]!, v = req.rawHeaders[i + 1]!;
          lines.push(`${k}: ${k.toLowerCase() === "host" ? `localhost:${t.port}` : v}`);
        }
        up.write(lines.join("\r\n") + "\r\n\r\n");
        if (head.length) up.write(head);
        up.pipe(socket);
        socket.pipe(up);
      });
      up.on("error", () => socket.destroy());
      socket.on("error", () => up.destroy());
    });
    let at = PROXY_FIRST;
    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" && at < PROXY_LAST) { at++; server.listen(at, "127.0.0.1"); return; }
      proxies.delete(key);
      reject(err.code === "EADDRINUSE" ? new Error("No free preview port. Restart Podyum.") : err);
    });
    server.on("listening", () => { proxyPorts.add(at); resolve(at); });
    server.listen(at, "127.0.0.1");
    server.unref();
  });
  proxies.set(key, started);
  return started;
}

export function previewTarget(body: { port?: unknown; url?: unknown; path?: unknown }, home = os.homedir()): { target: PreviewTarget; path: string } {
  if (body.port !== undefined) return { target: { kind: "port", port: validPort(body.port) }, path: "/" };
  if (typeof body.path === "string" && body.path.trim()) {
    let p = body.path.trim();
    if (p.startsWith("file://")) { try { p = fileURLToPath(p); } catch { throw new Error("That file address is not valid."); } }
    if (p === "~" || p.startsWith("~/")) p = path.join(home, p.slice(1));
    if (!path.isAbsolute(p)) throw new Error("Give the full path, like /Users/you/site/index.html or ~/site.");
    p = path.resolve(p);
    let st: fs.Stats;
    try { st = fs.statSync(p); } catch { throw new Error(`Nothing at ${p}.`); }
    return st.isDirectory() ? { target: { kind: "dir", dir: p }, path: "/" } : { target: { kind: "dir", dir: path.dirname(p) }, path: "/" + encodeURIComponent(path.basename(p)) };
  }
  if (typeof body.url === "string" && body.url.trim()) {
    let u: URL;
    try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(body.url.trim()) ? body.url.trim() : "https://" + body.url.trim()); } catch { throw new Error("That address is not valid."); }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Only http and https addresses open here.");
    if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) && u.port) return { target: { kind: "port", port: validPort(u.port) }, path: u.pathname + u.search };
    return { target: { kind: "web", origin: u.origin }, path: u.pathname + u.search };
  }
  throw new Error("Give a port, an address or a file path.");
}

export type ListenPort = { port: number; command: string; pid: number; cwd?: string; here?: boolean };

export function parseLsofListen(out: string): ListenPort[] {
  const seen = new Map<number, ListenPort>();
  let pid = 0, command = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("c")) command = line.slice(1);
    else if (line.startsWith("n")) {
      const m = /:(\d+)$/.exec(line);
      const host = line.slice(1, m ? line.length - m[0].length : undefined);
      if (!m || !/^(\*|127\.0\.0\.1|\[::1\]|\[::\]|localhost|0\.0\.0\.0)$/.test(host)) continue;
      const port = Number(m[1]);
      if (port >= 1024 && !seen.has(port)) seen.set(port, { port, command, pid });
    }
  }
  return [...seen.values()].sort((a, b) => a.port - b.port);
}

const run = (cmd: string, args: string[]) => new Promise<string>((resolve) => {
  execFile(cmd, args, { timeout: 4000, maxBuffer: 1 << 20 }, (_e, stdout) => resolve(String(stdout ?? "")));
});

export async function listenPorts(cwd?: string, skip: number[] = []): Promise<ListenPort[]> {
  const ports = parseLsofListen(await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"])).filter((p) => !skip.includes(p.port) && !proxyPorts.has(p.port) && p.pid !== process.pid);
  if (!ports.length) return [];
  const pids = [...new Set(ports.map((p) => p.pid))];
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of (await run("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")])).split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n")) cwds.set(pid, line.slice(1));
  }
  const within = (dir?: string) => !!cwd && !!dir && (dir === cwd || dir.startsWith(cwd + path.sep));
  return ports
    .map((p) => ({ ...p, cwd: cwds.get(p.pid), here: within(cwds.get(p.pid)) }))
    .filter((p) => p.cwd && p.cwd !== "/")
    .sort((a, b) => Number(b.here) - Number(a.here) || a.port - b.port)
    .slice(0, 30);
}
