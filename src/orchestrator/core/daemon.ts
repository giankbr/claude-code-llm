import { updateBuiltin } from "../builtinskills.ts";
import net from "node:net";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SessionManager, type Session } from "./manager.ts";
import { AcpSession } from "./acp-session.ts";
import {
  drainLines,
  encodeLine,
  type Event,
  type Request,
  type Response,
} from "../protocol.ts";
import { PID_PATH, SOCKET_PATH, STATE_DIR } from "../paths.ts";

type Follow = { off: () => void };

export function followSession(session: Session, sink: (msg: Event) => void): () => void {
  const onData = (c: string) => sink({ event: "data", sessionId: session.id, chunk: c });
  const onExit = (code: number) => sink({ event: "exit", sessionId: session.id, exitCode: code });
  session.on("data", onData);
  session.on("exit", onExit);
  return () => {
    session.off("data", onData);
    session.off("exit", onExit);
  };
}

function send(sock: net.Socket, msg: Response | Event): void {
  if (!sock.destroyed) sock.write(encodeLine(msg));
}

class Daemon {
  private readonly manager = new SessionManager();
  private readonly server: net.Server;
  private closing = false;

  constructor() {
    this.server = net.createServer((sock) => this.onConnection(sock));
  }

  private onConnection(sock: net.Socket): void {
    sock.setEncoding("utf8");
    let buf = "";
    const follows = new Map<string, Follow>();

    const unfollow = (sessionId: string) => {
      const f = follows.get(sessionId);
      if (!f) return;
      f.off();
      follows.delete(sessionId);
    };

    const parts: string[] = [];
    sock.on("data", (chunk: string) => {
      if (!chunk.includes("\n")) {
        parts.push(chunk);
        return;
      }
      buf = parts.length > 0 ? buf + parts.join("") + chunk : buf + chunk;
      parts.length = 0;
      const { items, rest } = drainLines<Request>(buf);
      buf = rest;
      for (const req of items) {
        this.dispatch(sock, req, follows, unfollow).catch((err) => {
          send(sock, { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
        });
      }
    });

    const cleanup = () => {
      for (const id of [...follows.keys()]) unfollow(id);
    };
    sock.on("close", cleanup);
    sock.on("error", cleanup);
  }

  private async dispatch(
    sock: net.Socket,
    req: Request,
    follows: Map<string, Follow>,
    unfollow: (id: string) => void
  ): Promise<void> {
    const ok = (data?: unknown) => send(sock, { id: req.id, ok: true, data });
    switch (req.type) {
      case "ping":
        return ok({ pong: true, pid: process.pid });

      case "spawn":
        return ok((await this.manager.spawn(req.options)).meta());

      case "list":
        return ok(this.manager.list());

      case "agents":
        return ok(await this.manager.agents());

      case "logs": {
        const session = this.need(req.sessionId);
        if (session instanceof AcpSession) {
          const text = session.transcript();
          ok(req.tail && req.tail > 0 ? text.slice(-req.tail) : text);
        } else {
          ok(session.snapshot(req.tail));
        }
        if (req.follow) {
          unfollow(session.id);
          follows.set(session.id, { off: followSession(session, (m) => send(sock, m)) });
        }
        return;
      }

      case "screen": {
        const session = this.need(req.sessionId);
        return ok(session instanceof AcpSession ? session.transcript() : session.screen());
      }

      case "ptyStream": {
        const session = this.need(req.sessionId);
        if (session instanceof AcpSession) throw new Error("Not a terminal session");
        ok(session.streamSnapshot());
        unfollow(session.id);
        follows.set(session.id, { off: followSession(session, (m) => send(sock, m)) });
        if (session.status === "exited") send(sock, { event: "exit", sessionId: session.id, exitCode: session.exitCode ?? 0 });
        return;
      }

      case "watchPr":
        await this.manager.watchPr(req.sessionId, req.on);
        return ok();

      case "mcpOff":
        this.manager.mcpOff(req.sessionId, req.off);
        return ok();

      case "flag":
        this.manager.flag(req.sessionId, req.pinned, req.archived, req.snoozed);
        return ok();

      case "send": {
        const session = this.need(req.sessionId);
        if (session instanceof AcpSession) {
          if (!req.enter) throw new Error("Not a terminal session");
          session.prompt(req.data);
        } else {
          session.write(req.enter ? req.data + "\r" : req.data);
        }
        return ok();
      }

      case "resize":
        this.manager.pty(req.sessionId).resize(req.cols, req.rows);
        return ok();

      case "kill":
        this.need(req.sessionId).kill(req.signal || "SIGTERM");
        return ok();

      case "report":
        this.manager.report(req.fromSessionId, req.text);
        return ok();

      case "thread":
        return ok(this.manager.acp(req.sessionId).snapshot(req.since));

      case "prompt":
        return ok(await this.manager.prompt(req.sessionId, req.text, req.files, req.images, req.role));

      case "automations":
        return ok(this.manager.automations());

      case "automationSave":
        return ok(this.manager.saveAutomation(req.automation));

      case "automationRemove":
        this.manager.removeAutomation(req.automationId);
        return ok();

      case "automationRun":
        return ok((await this.manager.runAutomation(req.automationId)).meta());

      case "claudeHistory":
        return ok(await this.manager.claudeHistory());

      case "importClaude":
        return ok((await this.manager.importClaude(req.sessionId)).meta());

      case "limits":
        return ok(await this.manager.limits(req.refresh === true));

      case "handoff":
        return ok((await this.manager.handoff(req.sessionId, req.agent, req.model, req.cwd)).meta());

      case "fork":
        return ok((await this.manager.fork(req.sessionId, req.model, req.upTo)).meta());

      case "buildPlan":
        return ok((await this.manager.buildPlan(req.sessionId, req.itemId, req.model)).meta());

      case "terminal":
        return ok(this.manager.terminal(String(req.sessionId)).meta());

      case "terminalNew":
        return ok(this.manager.newTerminal(String(req.sessionId)).meta());

      case "getSettings":
        return ok(this.manager.settings());

      case "setSettings":
        return ok(await this.manager.setSettings(req.settings));

      case "queue":
        return ok(this.manager.queue());

      case "queueAdd":
        return ok(this.manager.queueAdd(req.task));

      case "queueRemove":
        return ok(this.manager.queueRemove(req.taskId));

      case "queueMove":
        return ok(this.manager.queueMove(req.taskId, req.by));

      case "queueClear":
        return ok(this.manager.queueClear());

      case "queueRun":
        return ok(this.manager.queueRun(req.on));

      case "panelCall":
        return ok(await this.manager.panelCall(req.sessionId, req.op, req.args));

      case "panelNext":
        try { writeFileSync(path.join(STATE_DIR, "panel.live"), ""); } catch {  }
        return ok(await this.manager.panel.next(typeof req.wait === "number" ? req.wait : 25_000));

      case "panelResult":
        this.manager.panel.result(String(req.callId), req.ok === true, req.data);
        return ok();

      case "threadPanel":
        this.manager.setPanel(req.sessionId, req.on);
        return ok();

      case "testPush":
        await this.manager.testPush();
        return ok();

      case "presence":
        this.manager.presence({ visible: req.visible === true, sessionId: req.sessionId, page: req.page });
        return ok();

      case "unqueue":
        this.manager.acp(req.sessionId).unqueue(String(req.queueId));
        return ok();

      case "resume":
        this.manager.acp(req.sessionId).resume();
        return ok();

      case "remove":
        await this.manager.remove(req.sessionId);
        return ok();

      case "rename":
        this.manager.rename(req.sessionId, req.name);
        return ok();

      case "search":
        return ok(await this.manager.search(req.query));

      case "cancel":
        this.manager.acp(req.sessionId).cancel();
        return ok();

      case "permission":
        this.manager.acp(req.sessionId).permission(String(req.requestId), req.optionId ?? null);
        return ok();

      case "setConfig":
        await this.manager.acp(req.sessionId).setConfig(String(req.configId), String(req.value));
        return ok();

      case "shutdown":
        ok();
        void this.shutdown();
        return;

      default:
        return send(sock, { id: (req as Request).id, ok: false, error: "Unknown request type" });
    }
  }

  private need(id: string): Session {
    const session = this.manager.get(id);
    if (!session) throw new Error(`No session ${id}`);
    return session;
  }

  async start(): Promise<void> {
    if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    await this.ensureSingleInstance();
    if (process.env.NODE_ENV !== "test") try { updateBuiltin(STATE_DIR); } catch {  }

    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(SOCKET_PATH, () => {
        this.server.off("error", reject);
        resolve();
      });
    });

    writeFileSync(PID_PATH, String(process.pid));
    process.on("unhandledRejection", (err) => {
      console.error("[podyum] unhandled rejection:", err);
    });
    process.on("uncaughtException", (err) => {
      console.error("[podyum] uncaught exception:", err);
    });
    process.on("SIGINT", () => void this.shutdown());
    process.on("SIGTERM", () => void this.shutdown());
    console.log(`[podyum] listening on ${SOCKET_PATH} (pid ${process.pid})`);
  }

  private async ensureSingleInstance(): Promise<void> {
    if (process.platform !== "win32" && !existsSync(SOCKET_PATH)) return;
    const alive = await new Promise<boolean>((resolve) => {
      const probe = net.connect(SOCKET_PATH);
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => resolve(false));
    });
    if (alive) throw new Error("Daemon already running");
    if (process.platform !== "win32") rmSync(SOCKET_PATH, { force: true });
  }

  private async shutdown(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.manager.killAll();
    this.server.close();
    await Promise.race([this.manager.flush().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5000))]);
    if (process.platform !== "win32") rmSync(SOCKET_PATH, { force: true });
    rmSync(PID_PATH, { force: true });
    process.exit(0);
  }
}

if (import.meta.main) {
  new Daemon().start().catch((err) => {
    console.error(`[podyum] failed: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}
