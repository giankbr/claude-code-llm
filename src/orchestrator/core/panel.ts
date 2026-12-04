export type PanelCall = { callId: string; sessionId: string; op: string; args: Record<string, unknown> };
type Pending = PanelCall & { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export const PANEL_OPS = ["open", "read", "click", "type", "press", "scroll", "back", "screenshot"] as const;
const DRIVER_GONE_MS = 40_000;

export class PanelBroker {
  private readonly queue: Pending[] = [];
  private readonly sent = new Map<string, Pending>();
  private readonly waiters: ((c: PanelCall | null) => void)[] = [];
  private lastPoll = 0;
  private n = 0;

  call(sessionId: string, op: string, args: unknown, timeoutMs = 90_000): Promise<unknown> {
    if (!(PANEL_OPS as readonly string[]).includes(op)) return Promise.reject(new Error(`Unknown action ${op}.`));
    if (Date.now() - this.lastPoll > DRIVER_GONE_MS && !this.waiters.length) {
      return Promise.reject(new Error("The Podyum desktop app is not open, and the panel browser runs there. Ask the user to open it."));
    }
    return new Promise((resolve, reject) => {
      const callId = `p${++this.n}`;
      const timer = setTimeout(() => {
        this.drop(callId);
        reject(new Error("The panel browser did not answer in time."));
      }, timeoutMs);
      timer.unref();
      const p: Pending = { callId, sessionId, op, args: args && typeof args === "object" ? (args as Record<string, unknown>) : {}, resolve, reject, timer };
      const w = this.waiters.shift();
      if (w) { this.sent.set(callId, p); w(this.plain(p)); }
      else this.queue.push(p);
    });
  }

  next(waitMs: number): Promise<PanelCall | null> {
    this.lastPoll = Date.now();
    const p = this.queue.shift();
    if (p) { this.sent.set(p.callId, p); return Promise.resolve(this.plain(p)); }
    return new Promise((resolve) => {
      const done = (c: PanelCall | null) => { clearTimeout(t); this.lastPoll = Date.now(); resolve(c); };
      const t = setTimeout(() => {
        const at = this.waiters.indexOf(done);
        if (at >= 0) this.waiters.splice(at, 1);
        done(null);
      }, Math.max(1000, Math.min(waitMs, 30_000)));
      t.unref();
      this.waiters.push(done);
    });
  }

  result(callId: string, ok: boolean, data: unknown): void {
    const p = this.sent.get(callId);
    if (!p) return;
    this.sent.delete(callId);
    clearTimeout(p.timer);
    if (ok) p.resolve(data);
    else p.reject(new Error(typeof data === "string" && data ? data : "The action failed."));
  }

  private drop(callId: string): void {
    this.sent.delete(callId);
    const at = this.queue.findIndex((q) => q.callId === callId);
    if (at >= 0) this.queue.splice(at, 1);
  }

  private plain(p: Pending): PanelCall {
    return { callId: p.callId, sessionId: p.sessionId, op: p.op, args: p.args };
  }
}
