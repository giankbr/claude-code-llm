import net from "node:net";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { SessionManager } from "./manager.ts";
import type { AgentSession } from "./session.ts";
import {
  drainLines,
  encodeLine,
  type Event,
  type Request,
  type Response,
} from "../protocol.ts";
import { PID_PATH, SOCKET_PATH, STATE_DIR } from "../paths.ts";

/** Per-connection state: which sessions this socket follows, with its cleanup handlers. */
type Follow = { session: AgentSession; onData: (c: string) => void; onExit: (code: number) => void };

function send(sock: net.Socket, msg: Response | Event): void {
  if (!sock.destroyed) sock.write(encodeLine(msg));
}

class Daemon {
  private readonly manager = new SessionManager();
  private readonly server: net.Server;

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
      f.session.off("data", f.onData);
      f.session.off("exit", f.onExit);
      follows.delete(sessionId);
    };

    sock.on("data", (chunk: string) => {
      buf += chunk;
      const { items, rest } = drainLines<Request>(buf);
      buf = rest;
      for (const req of items) this.dispatch(sock, req, follows, unfollow);
    });

    const cleanup = () => {
      for (const id of [...follows.keys()]) unfollow(id);
    };
    sock.on("close", cleanup);
    sock.on("error", cleanup);
  }

  private dispatch(
    sock: net.Socket,
    req: Request,
    follows: Map<string, Follow>,
    unfollow: (id: string) => void
  ): void {
    try {
      switch (req.type) {
        case "ping":
          return send(sock, { id: req.id, ok: true, data: { pong: true, pid: process.pid } });

        case "spawn": {
          const session = this.manager.spawn(req.options);
          return send(sock, { id: req.id, ok: true, data: session.meta() });
        }

        case "list":
          return send(sock, { id: req.id, ok: true, data: this.manager.list() });

        case "logs": {
          const session = this.manager.get(req.sessionId);
          if (!session) throw new Error(`No session ${req.sessionId}`);
          send(sock, { id: req.id, ok: true, data: session.snapshot(req.tail) });
          if (req.follow) {
            const onData = (c: string) => send(sock, { event: "data", sessionId: session.id, chunk: c });
            const onExit = (code: number) =>
              send(sock, { event: "exit", sessionId: session.id, exitCode: code });
            session.on("data", onData);
            session.on("exit", onExit);
            follows.set(session.id, { session, onData, onExit });
          }
          return;
        }

        case "screen": {
          const session = this.manager.get(req.sessionId);
          if (!session) throw new Error(`No session ${req.sessionId}`);
          return send(sock, { id: req.id, ok: true, data: session.screen() });
        }

        case "send": {
          const session = this.manager.get(req.sessionId);
          if (!session) throw new Error(`No session ${req.sessionId}`);
          session.write(req.enter ? req.data + "\r" : req.data);
          return send(sock, { id: req.id, ok: true });
        }

        case "resize": {
          const session = this.manager.get(req.sessionId);
          if (!session) throw new Error(`No session ${req.sessionId}`);
          session.resize(req.cols, req.rows);
          return send(sock, { id: req.id, ok: true });
        }

        case "kill": {
          const session = this.manager.get(req.sessionId);
          if (!session) throw new Error(`No session ${req.sessionId}`);
          session.kill(req.signal || "SIGTERM");
          return send(sock, { id: req.id, ok: true });
        }

        case "report": {
          this.manager.report(req.fromSessionId, req.text);
          return send(sock, { id: req.id, ok: true });
        }

        case "shutdown":
          send(sock, { id: req.id, ok: true });
          return this.shutdown();

        default:
          return send(sock, { id: (req as Request).id, ok: false, error: "Unknown request type" });
      }
    } catch (err) {
      send(sock, { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  async start(): Promise<void> {
    if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    await this.ensureSingleInstance();

    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(SOCKET_PATH, () => {
        this.server.off("error", reject);
        resolve();
      });
    });

    writeFileSync(PID_PATH, String(process.pid));
    process.on("SIGINT", () => this.shutdown());
    process.on("SIGTERM", () => this.shutdown());
    // eslint-disable-next-line no-console
    console.log(`[maestro] listening on ${SOCKET_PATH} (pid ${process.pid})`);
  }

  /** If a stale socket exists, remove it; if a live daemon answers, refuse to start. */
  private async ensureSingleInstance(): Promise<void> {
    if (!existsSync(SOCKET_PATH)) return;
    const alive = await new Promise<boolean>((resolve) => {
      const probe = net.connect(SOCKET_PATH);
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => resolve(false));
    });
    if (alive) throw new Error("Daemon already running");
    rmSync(SOCKET_PATH, { force: true });
  }

  private shutdown(): void {
    this.manager.killAll();
    this.server.close();
    rmSync(SOCKET_PATH, { force: true });
    rmSync(PID_PATH, { force: true });
    process.exit(0);
  }
}

new Daemon().start().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`[maestro] failed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
