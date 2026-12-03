import net from "node:net";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  drainLines,
  encodeLine,
  type Event,
  type Incoming,
  type Request,
  type RequestBody,
  type Response,
} from "./protocol.ts";
import { daemonEntry, SOCKET_PATH } from "./paths.ts";

/** Error message of a request whose daemon connection closed before the answer. */
export const DAEMON_GONE = "The daemon connection closed";

let reqCounter = 0;
function nextReqId(): string {
  reqCounter += 1;
  return `r${Date.now()}-${reqCounter}`;
}

// Active daemon socket. Overridden (to a local SSH-forwarded socket) for a
// remote machine; `remoteMode` then stops us from spawning a local daemon.
let activeSocket = SOCKET_PATH;
let remoteMode = false;

/** Point the client at a different socket (e.g. an SSH-forwarded remote daemon). */
export function useSocket(sock: string): void {
  activeSocket = sock;
  remoteMode = true;
}

/** Thin NDJSON client over the daemon's unix socket. */
export class OrchestratorClient {
  private readonly sock: net.Socket;

  private constructor(sock: net.Socket) {
    this.sock = sock;
  }

  static connect(): Promise<OrchestratorClient> {
    return new Promise((resolve, reject) => {
      const sock = net.connect(activeSocket);
      sock.setEncoding("utf8");
      sock.once("connect", () => resolve(new OrchestratorClient(sock)));
      sock.once("error", reject);
    });
  }

  /** Send a request and resolve with its single response. */
  request<T = unknown>(req: RequestBody): Promise<T> {
    const id = nextReqId();
    const full = { ...req, id } as Request;
    return new Promise<T>((resolve, reject) => {
      if (this.sock.destroyed) return reject(new Error(DAEMON_GONE));
      let buf = "";
      // A daemon that goes away mid-request must fail the request, not leave it waiting forever.
      const onClose = () => { this.sock.off("data", onData); reject(new Error(DAEMON_GONE)); };
      const onData = (chunk: string) => {
        buf += chunk;
        const { items, rest } = drainLines<Incoming>(buf);
        buf = rest;
        for (const msg of items) {
          if ("id" in msg && msg.id === id) {
            this.sock.off("data", onData);
            this.sock.off("close", onClose);
            const res = msg as Response;
            if (res.ok) resolve(res.data as T);
            else reject(new Error(res.error));
            return;
          }
        }
      };
      this.sock.on("data", onData);
      this.sock.once("close", onClose);
      this.sock.write(encodeLine(full));
    });
  }

  /** True once the socket has closed; a new client is needed after that. */
  get closed(): boolean {
    return this.sock.destroyed;
  }

  /**
   * Send a follow request: resolves with the initial snapshot, then calls
   * `onEvent` for every streamed event until the connection is closed.
   */
  follow(
    req: { sessionId: string; tail?: number },
    onEvent: (e: Event) => void
  ): Promise<string> {
    const id = nextReqId();
    const full: Request = { id, type: "logs", sessionId: req.sessionId, tail: req.tail, follow: true };
    return new Promise<string>((resolve, reject) => {
      let buf = "";
      let acked = false;
      const onData = (chunk: string) => {
        buf += chunk;
        const { items, rest } = drainLines<Incoming>(buf);
        buf = rest;
        for (const msg of items) {
          if (!acked && "id" in msg && msg.id === id) {
            acked = true;
            const res = msg as Response;
            if (res.ok) resolve(res.data as string);
            else reject(new Error(res.error));
          } else if ("event" in msg) {
            onEvent(msg as Event);
          }
        }
      };
      this.sock.on("data", onData);
      this.sock.write(encodeLine(full));
    });
  }

  /**
   * Send a follow-style request on this (ideally dedicated) connection: resolve
   * with the ack data, then call `onEvent` for every streamed event until the
   * connection closes. Like `follow`, but for any request type and any ack shape.
   */
  followRequest<T>(req: RequestBody, onEvent: (e: Event) => void): Promise<T> {
    const id = nextReqId();
    const full = { ...req, id } as Request;
    return new Promise<T>((resolve, reject) => {
      let buf = "";
      let acked = false;
      const onData = (chunk: string) => {
        buf += chunk;
        const { items, rest } = drainLines<Incoming>(buf);
        buf = rest;
        for (const msg of items) {
          if (!acked && "id" in msg && msg.id === id) {
            acked = true;
            const res = msg as Response;
            if (res.ok) resolve(res.data as T);
            else reject(new Error(res.error));
          } else if ("event" in msg) {
            onEvent(msg as Event);
          }
        }
      };
      this.sock.on("data", onData);
      this.sock.write(encodeLine(full));
    });
  }

  /** Run `cb` once when the underlying socket closes (e.g. the daemon went away). */
  onClose(cb: () => void): void {
    this.sock.once("close", cb);
  }

  close(): void {
    this.sock.destroy();
  }
}

/** True if a daemon answers a ping within `timeoutMs`. */
export async function isDaemonRunning(timeoutMs = 500): Promise<boolean> {
  if (!remoteMode && !existsSync(activeSocket)) return false;
  try {
    const client = await OrchestratorClient.connect();
    const ok = await Promise.race([
      client.request({ type: "ping" }).then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs)),
    ]);
    client.close();
    return ok;
  } catch {
    return false;
  }
}

/** Start the daemon detached (under Node, for node-pty) and wait until it answers. */
export async function ensureDaemon(): Promise<void> {
  if (await isDaemonRunning()) return;
  // Never spawn a local daemon for a remote machine — the tunnel must reach one.
  if (remoteMode) {
    throw new Error("remote daemon not reachable — is `maestro daemon start` running there?");
  }
  const node = process.env.MAESTRO_NODE || "node";
  const child = spawn(node, [daemonEntry()], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await isDaemonRunning()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Daemon did not come up within 5s");
}
