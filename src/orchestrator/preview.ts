import { execFile } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";

const proxies = new Map<number, Promise<number>>();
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

export function previewProxy(target: number, own: number[] = []): Promise<number> {
  if (own.includes(target)) return Promise.reject(new Error("That port is Podyum itself."));
  const hit = proxies.get(target);
  if (hit) return hit;
  const started = new Promise<number>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const up = http.request({
        host: "127.0.0.1",
        port: target,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: `localhost:${target}` },
      }, (r) => {
        res.writeHead(r.statusCode ?? 502, frameHeaders(r.headers));
        r.pipe(res);
      });
      up.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/html; charset=utf-8" });
        res.end(`<body style="font:14px system-ui;color:#999;background:#111;display:grid;place-items:center;height:90vh">Nothing answers on port ${target}. Start the dev server, then reload.</body>`);
      });
      req.pipe(up);
    });
    server.on("upgrade", (req, socket, head) => {
      const up = net.connect(target, "127.0.0.1", () => {
        const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i]!, v = req.rawHeaders[i + 1]!;
          lines.push(`${k}: ${k.toLowerCase() === "host" ? `localhost:${target}` : v}`);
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
      proxies.delete(target);
      reject(err.code === "EADDRINUSE" ? new Error("No free preview port. Restart Podyum.") : err);
    });
    server.on("listening", () => { proxyPorts.add(at); resolve(at); });
    server.listen(at, "127.0.0.1");
    server.unref();
  });
  proxies.set(target, started);
  return started;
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
