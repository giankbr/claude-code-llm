import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDaemon, OrchestratorClient } from "./client.ts";
import type { SessionMeta, SpawnOptions } from "./protocol.ts";
import { readChat } from "./transcript.ts";

// Named app.html (not index.html) because the repo .gitignore ignores index.html.
const PAGE = new URL("./web/app.html", import.meta.url).pathname;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b));
  });
}

function json(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
}

/** Browser GUI: a tiny local HTTP server proxying the daemon (poll-based). */
export async function runWeb(port = 4123): Promise<void> {
  await ensureDaemon();
  const client = await OrchestratorClient.connect();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(PAGE, "utf8"));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/list") {
        return json(res, 200, await client.request<SessionMeta[]>({ type: "list" }));
      }
      if (req.method === "GET" && url.pathname === "/api/screen") {
        const id = url.searchParams.get("id") || "";
        return json(res, 200, { screen: await client.request<string>({ type: "screen", sessionId: id }) });
      }
      if (req.method === "GET" && url.pathname === "/api/messages") {
        const id = url.searchParams.get("id") || "";
        const meta = (await client.request<SessionMeta[]>({ type: "list" })).find((s) => s.id === id);
        return json(res, 200, meta ? readChat(meta) : { available: false, items: [] });
      }
      if (req.method === "POST" && url.pathname === "/api/spawn") {
        const opts = JSON.parse((await readBody(req)) || "{}") as SpawnOptions;
        if (opts.cwd) {
          // The page sends the folder as typed: expand ~ and refuse a missing one
          // here, so the user gets the reason instead of a dead session.
          opts.cwd = path.resolve(opts.cwd.replace(/^~(?=\/|$)/, os.homedir()));
          if (!existsSync(opts.cwd) || !statSync(opts.cwd).isDirectory()) {
            return json(res, 400, { error: `Folder not found: ${opts.cwd}` });
          }
        }
        return json(res, 200, await client.request<SessionMeta>({ type: "spawn", options: opts }));
      }
      if (req.method === "POST" && url.pathname === "/api/send") {
        const { id, data, enter } = JSON.parse((await readBody(req)) || "{}") as {
          id: string;
          data: string;
          enter?: boolean;
        };
        await client.request({ type: "send", sessionId: id, data, enter: enter !== false });
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/kill") {
        const { id } = JSON.parse((await readBody(req)) || "{}") as { id: string };
        await client.request({ type: "kill", sessionId: id });
        return json(res, 200, { ok: true });
      }
      json(res, 404, { error: "not found" });
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  // eslint-disable-next-line no-console
  console.log(`maestro web → http://127.0.0.1:${port}`);
}
