import http from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDaemon, OrchestratorClient } from "./client.ts";
import { createWorktree, repoRoot } from "./git.ts";
import { handleGitRoute } from "./gitapi.ts";
import type { AgentInfo, SessionMeta, SpawnOptions, ThreadResponse } from "./protocol.ts";
import { readChat } from "./transcript.ts";

// Named app.html (not index.html) because the repo .gitignore ignores index.html.
const PAGE = new URL("./web/app.html", import.meta.url).pathname;

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** An error with the HTTP status it should be answered with. */
class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_BODY = 2 * 1024 * 1024;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
      if (b.length > MAX_BODY) {
        reject(new HttpError(413, "The request is too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(b));
    req.on("error", reject);
  });
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readBody(req)) || "{}");
  } catch {
    throw new HttpError(400, "The request body is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "The request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function json(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || !v) throw new HttpError(400, `Missing ${what}`);
  return v;
}

/**
 * The server can start agents and run git, so only this machine's own pages may
 * call it: a request must name a local host (stops DNS rebinding) and, when the
 * browser sends an Origin, come from a local page (stops other websites).
 */
function isLocalRequest(req: http.IncomingMessage): boolean {
  const hostOf = (value: string): string | null => {
    try {
      return new URL(value.includes("://") ? value : `http://${value}`).hostname;
    } catch {
      return null;
    }
  };
  const host = hostOf(req.headers.host || "");
  if (!host || !LOCAL_HOSTS.has(host)) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  // The page must be this server's own: another app on localhost (a dev server
  // showing someone else's code) is not allowed to drive agents or git either.
  try {
    const from = new URL(origin);
    const ownPort = new URL(`http://${req.headers.host}`).port;
    return LOCAL_HOSTS.has(from.hostname) && from.port === ownPort;
  } catch {
    return false;
  }
}

/** Status for an error that came back from the daemon (its messages are written for the user). */
function daemonStatus(message: string): number {
  if (/^No session /.test(message)) return 404;
  if (message === "A turn is already running") return 409;
  return 400;
}

/** Browser GUI: a tiny local HTTP server proxying the daemon (poll-based). */
export async function runWeb(port = 4123): Promise<http.Server> {
  await ensureDaemon();
  const client = await OrchestratorClient.connect();

  /** A daemon request; its failures are the caller's fault unless proven otherwise. */
  const daemon: OrchestratorClient["request"] = async (body) => {
    try {
      return await client.request(body);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new HttpError(daemonStatus(message), message);
    }
  };
  const findMeta = async (id: unknown): Promise<SessionMeta | undefined> => {
    if (typeof id !== "string" || !id) return undefined;
    return (await daemon<SessionMeta[]>({ type: "list" })).find((s) => s.id === id);
  };

  const route = async (req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> => {
    const { pathname, searchParams: query } = url;
    const get = req.method === "GET";
    const post = req.method === "POST";

    if (get && pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(readFileSync(PAGE, "utf8"));
      return;
    }
    if (get && pathname === "/api/agents") {
      return json(res, 200, await daemon<AgentInfo[]>({ type: "agents" }));
    }
    if (get && pathname === "/api/list") {
      return json(res, 200, await daemon<SessionMeta[]>({ type: "list" }));
    }
    if (get && pathname === "/api/thread") {
      const since = Number(query.get("since") || 0);
      return json(
        res,
        200,
        await daemon<ThreadResponse>({
          type: "thread",
          sessionId: str(query.get("id"), "id"),
          since: Number.isFinite(since) && since > 0 ? since : 0,
        })
      );
    }
    if (get && pathname === "/api/screen") {
      const id = query.get("id") || "";
      return json(res, 200, { screen: await daemon<string>({ type: "screen", sessionId: id }) });
    }
    if (get && pathname === "/api/messages") {
      const meta = await findMeta(query.get("id"));
      return json(res, 200, meta && meta.transport !== "acp" ? readChat(meta) : { available: false, items: [] });
    }
    if (pathname.startsWith("/api/git/") && (get || post)) {
      const body = post ? await readJson(req) : undefined;
      const meta = await findMeta(post ? body!.id : query.get("id"));
      const result = await handleGitRoute(req.method!, pathname, query, body, meta);
      if (result) return json(res, result.status, result.data);
      return json(res, 404, { error: "Not found" });
    }
    if (post && pathname === "/api/spawn") {
      return json(res, 200, await spawn(await readJson(req)));
    }
    if (post && pathname === "/api/prompt") {
      const body = await readJson(req);
      if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "The message is empty");
      await daemon({ type: "prompt", sessionId: str(body.id, "id"), text: body.text });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/cancel") {
      const body = await readJson(req);
      await daemon({ type: "cancel", sessionId: str(body.id, "id") });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/permission") {
      const body = await readJson(req);
      const optionId = body.optionId === null || body.optionId === undefined ? null : str(body.optionId, "optionId");
      await daemon({
        type: "permission",
        sessionId: str(body.id, "id"),
        requestId: str(body.requestId, "requestId"),
        optionId,
      });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/config") {
      const body = await readJson(req);
      await daemon({
        type: "setConfig",
        sessionId: str(body.id, "id"),
        configId: str(body.configId, "configId"),
        value: str(body.value, "value"),
      });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/send") {
      const body = await readJson(req);
      await daemon({
        type: "send",
        sessionId: str(body.id, "id"),
        data: typeof body.data === "string" ? body.data : "",
        enter: body.enter !== false,
      });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/kill") {
      const body = await readJson(req);
      await daemon({ type: "kill", sessionId: str(body.id, "id") });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: "Not found" });
  };

  /** `{ agent, cwd?, name?, prompt?, worktree? }` → a new session with the catalog's transport. */
  const spawn = async (body: Record<string, unknown>): Promise<SessionMeta> => {
    const agentId = str(body.agent, "agent");
    const agent = (await daemon<AgentInfo[]>({ type: "agents" })).find((a) => a.id === agentId);
    if (!agent) throw new HttpError(400, `Unknown agent "${agentId}"`);
    if (!agent.available) throw new HttpError(400, agent.reason || `${agent.name} is not available`);

    const opts: SpawnOptions = { agent: agent.id, transport: agent.transport };
    if (typeof body.name === "string" && body.name.trim()) opts.name = body.name.trim();
    if (typeof body.prompt === "string" && body.prompt.trim()) opts.prompt = body.prompt;
    if (typeof body.cwd === "string" && body.cwd.trim()) {
      // The page sends the folder as typed: expand ~ and refuse a missing one
      // here, so the user gets the reason instead of a dead session.
      opts.cwd = path.resolve(body.cwd.trim().replace(/^~(?=\/|$)/, os.homedir()));
      if (!existsSync(opts.cwd) || !statSync(opts.cwd).isDirectory()) {
        throw new HttpError(400, `Folder not found: ${opts.cwd}`);
      }
    }
    if (body.worktree === true) {
      const from = opts.cwd || process.cwd();
      const repo = repoRoot(from);
      if (!repo) throw new HttpError(400, `${from} is not inside a git repository, so it cannot get its own worktree`);
      const key = Math.random().toString(36).slice(2, 8);
      try {
        opts.git = createWorktree(repo, key, opts.name);
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : String(err));
      }
      opts.cwd = opts.git.worktree;
    }
    return daemon<SessionMeta>({ type: "spawn", options: opts });
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!isLocalRequest(req)) return json(res, 403, { error: "This server only answers local pages" });
      await route(req, res, new URL(req.url || "/", "http://localhost"));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (!res.headersSent) json(res, status, { error: err instanceof Error ? err.message : String(err) });
      else res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  // eslint-disable-next-line no-console
  console.log(`maestro web → http://127.0.0.1:${port}`);
  return server;
}
