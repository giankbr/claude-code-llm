import { fileURLToPath } from "node:url";
import http from "node:http";
import { usageReport } from "./usage.ts";

export const STALE_DAEMON = "The background service is older than this window. Restart it to use this.";
import { foundMcpServer, foundMcpServers } from "./mcpfound.ts";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { PID_PATH, STATE_DIR } from "./paths.ts";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { BrowseError, listFolders } from "./browse.ts";
import { DAEMON_GONE, ensureDaemon, OrchestratorClient } from "./client.ts";
import { createWorktree, repoRoot } from "./git.ts";
import { FileInputError, findFiles, PROMPT_FILES_MAX } from "./files.ts";
import { handleGitRoute } from "./gitapi.ts";
import { checkPromptImages, ImageInputError } from "./core/images.ts";
import type { AgentInfo, Event, PlanUsage, PromptImage, PromptResult, SearchMatch, SessionMeta, Settings, SpawnOptions, ThreadResponse } from "./protocol.ts";
import { listFonts } from "./fonts.ts";
import type { ClaudeConversation } from "./claudehistory.ts";
import type { Automation } from "./core/automations.ts";
import { installSkills, listSkills, SkillInstallError } from "./skills.ts";
import { builtinNames, builtinReport, installBuiltin, parkTwins, removeBuiltin, restoreTwins } from "./builtinskills.ts";
import { listenPorts, previewProxy, previewTarget } from "./preview.ts";
import { shotFile } from "./agentbrowser.ts";
import { readChat } from "./transcript.ts";
import { planAsk } from "./core/plan.ts";
import { exportName, saveExport, threadMarkdown } from "./export.ts";
import { handleWorkspaceRoute } from "./workspace.ts";
import { qrPng, readShare, shareGate, shareLinks, writeShare, newKey } from "./share.ts";

const UI_DIR = fileURLToPath(new URL("./web/ui/", import.meta.url));
const PAGE = UI_DIR + "app.html";

const ASSET_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".map": "application/json; charset=utf-8",
};

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const STREAM_BUFFER_CAP = 8 * 1024 * 1024;

function pkgFile(pkg: string, field: "main" | "style"): string | null {
  try {
    const manifest = createRequire(import.meta.url).resolve(`${pkg}/package.json`);
    const rel = JSON.parse(readFileSync(manifest, "utf8"))[field];
    if (typeof rel !== "string") return null;
    const file = path.join(path.dirname(manifest), rel);
    return existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

const VENDOR: Record<string, { file: string | null; type: string }> = {
  "/vendor/xterm.js": { file: pkgFile("@xterm/xterm", "main"), type: "text/javascript; charset=utf-8" },
  "/vendor/xterm.css": { file: pkgFile("@xterm/xterm", "style"), type: "text/css; charset=utf-8" },
  "/vendor/addon-fit.js": { file: pkgFile("@xterm/addon-fit", "main"), type: "text/javascript; charset=utf-8" },
  "/vendor/symbols-nerd-font.woff2": { file: fileURLToPath(new URL("./web/vendor/SymbolsNerdFontMono-Regular.woff2", import.meta.url)), type: "font/woff2" },
  "/vendor/paper-mono.woff2": { file: fileURLToPath(new URL("./web/vendor/PaperMono-wght.woff2", import.meta.url)), type: "font/woff2" },
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_BODY = 2 * 1024 * 1024;
const MAX_PROMPT_BODY = 40 * 1024 * 1024;
const PROMPT_TEXT_MAX = 1_000_000;

const DRAIN_MAX = 256 * 1024 * 1024;

function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    const onData = (c: Buffer) => {
      size += c.length;
      if (size <= max) {
        chunks.push(c);
        return;
      }
      if (!refused) {
        refused = true;
        chunks.length = 0;
        reject(new HttpError(413, "The request is too large"));
      }
      if (size > max + DRAIN_MAX) req.destroy();
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req: http.IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readBody(req, max)) || "{}");
  } catch (err) {
    if (err instanceof HttpError) throw err;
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

function int(v: unknown, what: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new HttpError(400, `${what} must be a whole number from ${min} to ${max}`);
  }
  return v;
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || !v) throw new HttpError(400, `Missing ${what}`);
  return v;
}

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
  try {
    const from = new URL(origin);
    const ownPort = new URL(`http://${req.headers.host}`).port;
    return LOCAL_HOSTS.has(from.hostname) && from.port === ownPort;
  } catch {
    return false;
  }
}

function daemonStatus(message: string): number {
  if (/^No session /.test(message)) return 404;
  if (message === "The queue is full") return 409;
  if (message.startsWith("Could not save the settings")) return 500;
  return 400;
}

export async function runWeb(port = 4123): Promise<http.Server> {
  await ensureDaemon();
  let client = await OrchestratorClient.connect();
  void listFonts().catch(() => {});
  let reconnecting: Promise<OrchestratorClient> | null = null;
  const live = (): Promise<OrchestratorClient> => {
    if (!client.closed) return Promise.resolve(client);
    reconnecting ??= (async () => {
      await ensureDaemon();
      client = await OrchestratorClient.connect();
      return client;
    })().finally(() => { reconnecting = null; });
    return reconnecting;
  };

  const daemon: OrchestratorClient["request"] = async (body) => {
    try {
      try {
        return await (await live()).request(body);
      } catch (err) {
        if (!(err instanceof Error) || err.message !== DAEMON_GONE) throw err;
        return await (await live()).request(body);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === "Unknown request type") throw new HttpError(409, STALE_DAEMON);
      throw new HttpError(message === DAEMON_GONE || /ECONNREFUSED|ENOENT|did not come up/.test(message) ? 503 : daemonStatus(message), message);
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
    if (get && pathname.startsWith("/vendor/")) {
      return serveVendor(res, pathname);
    }
    if (get && pathname.startsWith("/assets/")) {
      return serveAsset(res, pathname);
    }
    if (get && pathname === "/api/pty/stream") {
      return streamPty(res, query.get("id") || "");
    }
    if (get && pathname === "/api/browse") {
      try {
        return json(res, 200, await listFolders(query.get("path") ?? undefined, { hidden: query.get("hidden") === "1" }));
      } catch (err) {
        if (err instanceof BrowseError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }
    if (get && pathname === "/api/fonts") {
      return json(res, 200, { fonts: await listFonts() });
    }
    if (post && pathname === "/api/daemon/restart") {
      const pidNow = () => { try { return readFileSync(PID_PATH, "utf8").trim(); } catch { return ""; } };
      const before = pidNow();
      await daemon({ type: "shutdown" }).catch(() => {});
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 250));
        try { await daemon({ type: "ping" }); if (pidNow() && pidNow() !== before) return json(res, 200, { ok: true }); } catch {  }
      }
      throw new HttpError(503, "The background service did not come back. Quit and reopen Podyum.");
    }
    if (get && pathname === "/api/usage/limits") {
      return json(res, 200, { accounts: await daemon<PlanUsage[]>({ type: "limits", refresh: url.searchParams.get("refresh") === "1" }) });
    }
    if (get && pathname === "/api/queue") return json(res, 200, await daemon({ type: "queue" }));
    if (post && pathname.startsWith("/api/queue/")) {
      const body = await readJson(req);
      const what = pathname.slice("/api/queue/".length);
      if (what === "add") return json(res, 200, await daemon({ type: "queueAdd", task: body }));
      if (what === "remove") return json(res, 200, await daemon({ type: "queueRemove", taskId: str(body.id, "id") }));
      if (what === "move") return json(res, 200, await daemon({ type: "queueMove", taskId: str(body.id, "id"), by: body.by === -1 ? -1 : 1 }));
      if (what === "clear") return json(res, 200, await daemon({ type: "queueClear" }));
      if (what === "run") return json(res, 200, await daemon({ type: "queueRun", on: body.on === true }));
    }
    if (get && pathname === "/api/automations") {
      return json(res, 200, { automations: await daemon<Automation[]>({ type: "automations" }) });
    }
    if (post && pathname === "/api/automations") {
      return json(res, 200, await daemon<Automation>({ type: "automationSave", automation: await readJson(req) }));
    }
    if (post && pathname === "/api/automations/remove") {
      const body = await readJson(req);
      await daemon({ type: "automationRemove", automationId: str(body.id, "id") });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/automations/run") {
      const body = await readJson(req);
      return json(res, 200, await daemon<SessionMeta>({ type: "automationRun", automationId: str(body.id, "id") }));
    }
    if (get && pathname === "/api/history/claude") {
      return json(res, 200, { conversations: await daemon<ClaudeConversation[]>({ type: "claudeHistory" }) });
    }
    if (post && pathname === "/api/history/claude/import") {
      const body = await readJson(req);
      return json(res, 200, await daemon<SessionMeta>({ type: "importClaude", sessionId: str(body.sessionId, "sessionId") }));
    }
    if (get && pathname === "/api/mcp/found") {
      return json(res, 200, { servers: foundMcpServers() });
    }
    if (post && pathname === "/api/mcp/import") {
      const body = await readJson(req);
      const found = foundMcpServer(str(body.key, "key"));
      if (!found) throw new HttpError(404, "That server is no longer configured, or it is not a local command.");
      const current = await daemon<Settings>({ type: "getSettings" });
      if (current.mcpServers.some((m) => m.name === found.name)) throw new HttpError(409, `A server named "${found.name}" is already added.`);
      return json(res, 200, await daemon<Settings>({ type: "setSettings", settings: { mcpServers: [...current.mcpServers, { ...found, enabled: true }] } }));
    }
    if (get && pathname === "/api/usage") {
      return json(res, 200, await usageReport());
    }
    if (get && pathname === "/api/skills") {
      return json(res, 200, { skills: listSkills() });
    }
    if (get && pathname === "/api/shot") {
      const file = shotFile(query.get("name") || "");
      if (!file) throw new HttpError(404, "No such screenshot");
      res.writeHead(200, { "content-type": /\.png$/i.test(file) ? "image/png" : /\.webp$/i.test(file) ? "image/webp" : "image/jpeg", "cache-control": "private, max-age=86400" });
      createReadStream(file).pipe(res);
      return;
    }
    if (get && pathname === "/api/preview/ports") {
      const id = query.get("id") || "";
      const meta = id ? (await daemon<SessionMeta[]>({ type: "list" })).find((m) => m.id === id) : undefined;
      return json(res, 200, { ports: await listenPorts(meta?.cwd, [port, share.port]) });
    }
    if (post && pathname === "/api/preview") {
      const body = await readJson(req);
      let picked: ReturnType<typeof previewTarget>;
      try { picked = previewTarget(body); } catch (err) { throw new HttpError(400, err instanceof Error ? err.message : "Bad address"); }
      const t = picked.target;
      if (t.kind === "port" && (t.port === port || t.port === share.port)) throw new HttpError(400, "That port is Podyum itself.");
      return json(res, 200, { url: `http://127.0.0.1:${await previewProxy(t)}/`, path: picked.path });
    }
    if (get && pathname === "/api/skills/builtin") {
      return json(res, 200, builtinReport(undefined, undefined, STATE_DIR));
    }
    if (post && pathname === "/api/skills/builtin") {
      const body = await readJson(req);
      if (typeof body.on !== "boolean") throw new HttpError(400, "on must be true or false");
      const named = typeof body.name === "string" && body.name ? [body.name] : undefined;
      if (named && !builtinNames().includes(named[0]!)) throw new HttpError(400, "No Podyum skill has that name.");
      const names = named ?? builtinNames();
      let left: string[], parked = 0, restored = 0, kept = 0;
      if (body.on) {
        left = installBuiltin(undefined, undefined, false, names);
        const on = builtinReport().skills.filter((k) => names.includes(k.name) && (k.state === "current" || k.state === "old" || k.state === "edited")).map((k) => k.name);
        parked = parkTwins(on, STATE_DIR).length;
      } else {
        left = removeBuiltin(undefined, undefined, names);
        const r = restoreTwins(STATE_DIR, named);
        restored = r.restored.length; kept = r.kept.length;
      }
      return json(res, 200, { ...builtinReport(undefined, undefined, STATE_DIR), left, parked, restored, kept });
    }
    if (post && pathname === "/api/skills/install") {
      const body = await readJson(req);
      const target = body.target === "shared" ? "shared" : "claude";
      try {
        return json(res, 200, await installSkills(str(body.source, "source"), target));
      } catch (err) {
        if (err instanceof SkillInstallError) throw new HttpError(400, err.message);
        throw err;
      }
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
    if (
      (get || post) &&
      (pathname.startsWith("/api/fs/") ||
        pathname.startsWith("/api/git/log") ||
        pathname.startsWith("/api/git/pr") ||
        pathname.startsWith("/api/git/branches") ||
        pathname.startsWith("/api/git/switch") ||
        pathname.startsWith("/api/open") ||
        pathname.startsWith("/api/scripts") ||
        pathname.startsWith("/api/checkpoints"))
    ) {
      const body = post ? await readJson(req) : undefined;
      const meta = await findMeta(post ? body!.id : query.get("id"));
      const result = await handleWorkspaceRoute(req.method!, pathname, query, body, meta);
      if (result) return json(res, result.status, result.data);
      return json(res, 404, { error: "Not found" });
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
    if (post && pathname === "/api/compare") {
      const body = await readJson(req);
      const agents = Array.isArray(body.agents) ? body.agents.filter((a): a is string => typeof a === "string" && !!a) : [];
      if (agents.length < 2 || agents.length > 4) throw new HttpError(400, "Pick 2 to 4 agents to compare");
      if (typeof body.prompt !== "string" || !body.prompt.trim()) throw new HttpError(400, "The message is empty");
      const group = "g" + Math.random().toString(36).slice(2, 10);
      const sessions: SessionMeta[] = [];
      for (const agent of agents) sessions.push(await spawn({ ...body, agent, worktree: true, group }));
      return json(res, 200, { group, sessions });
    }
    if (post && pathname === "/api/terminal") {
      const body = await readJson(req);
      return json(res, 200, await daemon<SessionMeta>({ type: "terminal", sessionId: str(body.id, "id") }));
    }
    if (post && pathname === "/api/terminal/new") {
      const body = await readJson(req);
      return json(res, 200, await daemon<SessionMeta>({ type: "terminalNew", sessionId: str(body.id, "id") }));
    }
    if (post && pathname === "/api/resize") {
      const body = await readJson(req);
      await daemon({
        type: "resize",
        sessionId: str(body.id, "id"),
        cols: int(body.cols, "cols", 20, 400),
        rows: int(body.rows, "rows", 5, 200),
      });
      return json(res, 200, { ok: true });
    }
    if (get && pathname === "/api/settings") {
      return json(res, 200, await daemon<Settings>({ type: "getSettings" }));
    }
    if (post && pathname === "/api/settings") {
      return json(res, 200, await daemon<Settings>({ type: "setSettings", settings: await readJson(req) }));
    }
    if (post && pathname === "/api/notify/test") {
      await daemon({ type: "testPush" });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/presence") {
      const body = await readJson(req);
      if (typeof body.visible !== "boolean") throw new HttpError(400, "visible must be true or false");
      await daemon({
        type: "presence",
        visible: body.visible,
        sessionId: typeof body.id === "string" && body.id ? body.id : undefined,
        page: typeof body.page === "string" && body.page ? body.page : undefined,
      });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/prompt") {
      const body = await readJson(req, MAX_PROMPT_BODY);
      if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "The message is empty");
      if (body.text.length > PROMPT_TEXT_MAX) throw new HttpError(400, "The message is too long (at most 1,000,000 characters).");
      let files: string[] | undefined;
      if (body.files !== undefined && body.files !== null) {
        if (!Array.isArray(body.files) || !body.files.every((f) => typeof f === "string" && f)) {
          throw new HttpError(400, "The files must be a list of paths.");
        }
        if (body.files.length > PROMPT_FILES_MAX) {
          throw new HttpError(400, `At most ${PROMPT_FILES_MAX} files can be added to one message.`);
        }
        files = body.files as string[];
      }
      let images: PromptImage[] | undefined;
      try {
        const checked = checkPromptImages(body.images);
        if (checked.length > 0) images = checked;
      } catch (err) {
        if (err instanceof ImageInputError) throw new HttpError(400, err.message);
        throw err;
      }
      const role = typeof body.role === "string" && body.role ? body.role.slice(0, 40) : undefined;
      const result = await daemon<PromptResult>({ type: "prompt", sessionId: str(body.id, "id"), text: body.plan === true ? planAsk(body.text) : body.text, files, images, role: body.plan === true ? "main" : role });
      return json(res, 200, { ok: true, queued: !!result?.queued, ...(result?.routed ? { routed: result.routed } : {}) });
    }
    if (post && pathname === "/api/handoff") {
      const body = await readJson(req);
      return json(res, 200, await daemon<SessionMeta>({ type: "handoff", sessionId: str(body.id, "id"), agent: str(body.agent, "agent"), model: typeof body.model === "string" && body.model ? body.model.slice(0, 120) : undefined, cwd: typeof body.cwd === "string" && body.cwd ? body.cwd : undefined }));
    }
    if (post && pathname === "/api/fork") {
      const body = await readJson(req);
      return json(res, 200, await daemon<SessionMeta>({ type: "fork", sessionId: str(body.id, "id"), model: typeof body.model === "string" && body.model ? body.model.slice(0, 120) : undefined, upTo: typeof body.upTo === "string" && body.upTo ? body.upTo.slice(0, 200) : undefined }));
    }
    if (post && pathname === "/api/build-plan") {
      const body = await readJson(req);
      return json(res, 200, await daemon<SessionMeta>({ type: "buildPlan", sessionId: str(body.id, "id"), itemId: str(body.itemId, "itemId").slice(0, 200), model: typeof body.model === "string" && body.model ? body.model.slice(0, 120) : undefined }));
    }
    if (post && pathname === "/api/unqueue") {
      const body = await readJson(req);
      await daemon({ type: "unqueue", sessionId: str(body.id, "id"), queueId: str(body.queueId, "queueId") });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/resume") {
      const body = await readJson(req);
      await daemon({ type: "resume", sessionId: str(body.id, "id") });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/remove") {
      const body = await readJson(req);
      await daemon({ type: "remove", sessionId: str(body.id, "id") });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/rename") {
      const body = await readJson(req);
      if (typeof body.name !== "string") throw new HttpError(400, "Missing name");
      await daemon({ type: "rename", sessionId: str(body.id, "id"), name: body.name });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/thread/watch") {
      const body = await readJson(req);
      await daemon({ type: "watchPr", sessionId: str(body.id, "id"), on: body.on === true });
      return json(res, 200, { ok: true });
    }
    if (post && (pathname === "/api/thread/export" || pathname === "/api/thread/export/save")) {
      const body = await readJson(req);
      const id = str(body.id, "id");
      const meta = (await daemon<SessionMeta[]>({ type: "list" })).find((m) => m.id === id);
      if (!meta) throw new HttpError(404, "No thread with that id.");
      const t = await daemon<ThreadResponse>({ type: "thread", sessionId: id, since: 0 });
      const markdown = threadMarkdown(meta, t.items);
      if (pathname === "/api/thread/export") return json(res, 200, { markdown });
      return json(res, 200, { markdown, path: saveExport(exportName(meta), markdown) });
    }
    if (post && pathname === "/api/thread/panel") {
      const body = await readJson(req);
      await daemon({ type: "threadPanel", sessionId: str(body.id, "id"), on: body.on === true });
      return json(res, 200, { ok: true });
    }
    if (get && pathname === "/api/panel/next") {
      return json(res, 200, { call: await daemon({ type: "panelNext", wait: 25_000 }) });
    }
    if (post && pathname === "/api/panel/result") {
      const body = await readJson(req, 16 * 1024 * 1024);
      await daemon({ type: "panelResult", callId: str(body.callId, "callId"), ok: body.ok === true, data: body.data });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/thread/mcp") {
      const body = await readJson(req);
      if (!Array.isArray(body.off) || body.off.some((x: unknown) => typeof x !== "string")) throw new HttpError(400, "off must be a list of server ids");
      await daemon({ type: "mcpOff", sessionId: str(body.id, "id"), off: body.off as string[] });
      return json(res, 200, { ok: true });
    }
    if (post && pathname === "/api/flag") {
      const body = await readJson(req);
      const flag: { type: "flag"; sessionId: string; pinned?: boolean; archived?: boolean; snoozed?: number | null } = {
        type: "flag",
        sessionId: str(body.id, "id"),
      };
      if (body.pinned !== undefined) {
        if (typeof body.pinned !== "boolean") throw new HttpError(400, "pinned must be true or false");
        flag.pinned = body.pinned;
      }
      if (body.snoozed !== undefined) {
        if (body.snoozed !== null && (typeof body.snoozed !== "number" || !Number.isFinite(body.snoozed))) throw new HttpError(400, "snoozed must be a time in milliseconds or null");
        flag.snoozed = body.snoozed;
      }
      if (body.archived !== undefined) {
        if (typeof body.archived !== "boolean") throw new HttpError(400, "archived must be true or false");
        flag.archived = body.archived;
      }
      await daemon(flag);
      return json(res, 200, { ok: true });
    }
    if (get && pathname === "/api/files") {
      const id = str(query.get("id"), "id");
      const meta = await findMeta(id);
      if (!meta) throw new HttpError(404, `No session ${id}`);
      try {
        return json(res, 200, { files: await findFiles(meta.git?.worktree ?? meta.cwd, query.get("q") ?? "") });
      } catch (err) {
        if (err instanceof FileInputError) throw new HttpError(400, err.message);
        throw new HttpError(500, "Could not list the files. Try again.");
      }
    }
    if (get && pathname === "/api/search") {
      const q = (query.get("q") ?? "").trim();
      if (q.length < 2 || q.length > 200) return json(res, 200, { matches: [] });
      return json(res, 200, { matches: await daemon<SearchMatch[]>({ type: "search", query: q }) });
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

  const serveVendor = (res: http.ServerResponse, pathname: string): void => {
    const entry = VENDOR[pathname];
    if (!entry || !entry.file || !existsSync(entry.file)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("That terminal file is not available. Install @xterm/xterm and @xterm/addon-fit.");
      return;
    }
    res.writeHead(200, { "content-type": entry.type, "cache-control": "public, max-age=31536000, immutable" });
    res.end(readFileSync(entry.file));
  };

  const serveAsset = (res: http.ServerResponse, pathname: string): void => {
    const name = path.basename(pathname);
    const file = path.join(UI_DIR, "assets", name);
    const type = ASSET_TYPES[path.extname(name).toLowerCase()];
    if (!type || path.dirname(file) !== path.join(UI_DIR, "assets") || !existsSync(file)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Not found. Build the web UI (cd webui && bun run build).");
      return;
    }
    res.writeHead(200, { "content-type": type, "cache-control": "public, max-age=31536000, immutable" });
    res.end(readFileSync(file));
  };

  const streamPty = async (res: http.ServerResponse, id: string): Promise<void> => {
    if (!id) throw new HttpError(400, "Missing id");
    let conn: OrchestratorClient;
    try {
      conn = await OrchestratorClient.connect();
    } catch {
      throw new HttpError(500, "Could not reach the daemon.");
    }

    let ended = false;
    let started = false;
    const pending: Event[] = [];
    let ping: ReturnType<typeof setInterval> | undefined;
    const end = () => {
      if (ended) return;
      ended = true;
      if (ping) clearInterval(ping);
      try {
        conn.close();
      } catch {
      }
      if (!res.writableEnded) res.end();
    };
    const emit = (e: Event): void => {
      if (ended || res.writableEnded) return;
      if (e.event === "data") {
        res.write(`event: data\ndata: ${JSON.stringify({ d: e.chunk })}\n\n`);
        if (res.writableLength > STREAM_BUFFER_CAP) {
          res.write(": overflow — stream dropped\n\n");
          end();
        }
      } else if (e.event === "exit") {
        res.write(`event: exit\ndata: ${JSON.stringify({ code: e.exitCode })}\n\n`);
        end();
      }
    };
    const onEvent = (e: Event): void => {
      if (e.event !== "data" && e.event !== "exit") return;
      if (started) emit(e);
      else pending.push(e);
    };
    conn.onClose(end);

    let snap: { d: string; cols: number; rows: number };
    try {
      snap = await conn.followRequest<{ d: string; cols: number; rows: number }>({ type: "ptyStream", sessionId: id }, onEvent);
    } catch (err) {
      try {
        conn.close();
      } catch {
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new HttpError(daemonStatus(message), message);
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`event: screen\ndata: ${JSON.stringify({ d: snap.d, cols: snap.cols, rows: snap.rows })}\n\n`);
    started = true;
    for (const e of pending) emit(e);
    pending.length = 0;
    res.on("close", end);
    ping = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 15000);
    ping.unref();
  };

  const spawn = async (body: Record<string, unknown>): Promise<SessionMeta> => {
    const agentId = str(body.agent, "agent");
    const agent = (await daemon<AgentInfo[]>({ type: "agents" })).find((a) => a.id === agentId);
    if (!agent) throw new HttpError(400, `Unknown agent "${agentId}"`);
    if (!agent.available) throw new HttpError(400, agent.reason || `${agent.name} is not available`);

    const opts: SpawnOptions = { agent: agent.id, transport: agent.transport };
    if (typeof body.name === "string" && body.name.trim()) opts.name = body.name.trim();
    if (typeof body.group === "string" && /^g[a-z0-9]{1,20}$/.test(body.group)) opts.group = body.group;
    if (typeof body.prompt === "string" && body.prompt.trim()) opts.prompt = body.plan === true ? planAsk(body.prompt) : body.prompt;
    if (typeof body.cwd === "string" && body.cwd.trim()) {
      opts.cwd = path.resolve(body.cwd.trim().replace(/^~(?=\/|$)/, os.homedir()));
      if (!existsSync(opts.cwd) || !statSync(opts.cwd).isDirectory()) {
        throw new HttpError(400, `Folder not found: ${opts.cwd}`);
      }
    }
    if (!opts.cwd && process.cwd() === path.parse(process.cwd()).root) opts.cwd = os.homedir();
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

  let share = readShare();
  let phone: http.Server | undefined;
  let phoneError = "";
  const startPhone = (): Promise<void> => new Promise((resolve) => {
    if (phone) return resolve();
    const srv = http.createServer(async (req, res) => {
      try {
        if (!shareGate(req, res, share.key)) return;
        const url = new URL(req.url || "/", "http://phone");
        if (url.pathname.startsWith("/api/share")) return json(res, 403, { error: "Change phone access on the computer." });
        if (url.pathname.startsWith("/api/preview")) return json(res, 403, { error: "The browser preview works on the computer only." });
        if (url.pathname === "/api/thread/export/save") return json(res, 403, { error: "Saving to Downloads works on the computer only. Copy it instead." });
        if (url.pathname.startsWith("/api/panel") || url.pathname === "/api/thread/panel") return json(res, 403, { error: "The panel browser works on the computer only." });
        await route(req, res, url);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        if (!res.headersSent) json(res, status, { error: err instanceof Error ? err.message : String(err) });
        else res.end();
      }
    });
    srv.once("error", (err: NodeJS.ErrnoException) => {
      phoneError = err.code === "EADDRINUSE" ? `Port ${share.port} is in use. Another Podyum window may be sharing already.` : err.message;
      phone = undefined;
      resolve();
    });
    srv.listen(share.port, "0.0.0.0", () => { phone = srv; phoneError = ""; resolve(); });
  });
  const stopPhone = (): Promise<void> => new Promise((resolve) => {
    const srv = phone; phone = undefined;
    if (!srv) return resolve();
    srv.closeAllConnections();
    srv.close(() => resolve());
  });
  const shareView = () => ({ on: share.on, live: !!phone, port: share.port, error: phoneError || undefined, links: share.on ? shareLinks(share) : [] });
  if (share.on) await startPhone();

  const server = http.createServer(async (req, res) => {
    try {
      if (!isLocalRequest(req)) return json(res, 403, { error: "This server only answers local pages" });
      const url = new URL(req.url || "/", "http://localhost");
      if (url.pathname === "/api/share" && req.method === "GET") return json(res, 200, shareView());
      if (url.pathname === "/api/share" && req.method === "POST") {
        const body = await readJson(req);
        if (body.renew === true) { share = { ...share, key: newKey() }; await stopPhone(); }
        if (typeof body.on === "boolean") share = { ...share, on: body.on };
        writeShare(share);
        if (share.on) await startPhone(); else await stopPhone();
        return json(res, 200, shareView());
      }
      if (url.pathname === "/api/share/qr" && req.method === "GET") {
        const wanted = url.searchParams.get("url") ?? "";
        if (!share.on || !shareLinks(share).some((l) => l.url === wanted)) return json(res, 404, { error: "No such link" });
        const png = await qrPng(wanted);
        if (!png) return json(res, 501, { error: "QR codes need macOS." });
        res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
        return res.end(png);
      }
      await route(req, res, url);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (!res.headersSent) json(res, status, { error: err instanceof Error ? err.message : String(err) });
      else res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(`podyum web → http://127.0.0.1:${port}`);
  return server;
}
