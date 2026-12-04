import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { which } from "./core/catalog.ts";
import type { PresenceReport, Settings } from "./protocol.ts";

export const PRESENCE_MS = 20_000;
export const MIN_TURN_MS = 10_000;
export const THREAD_LIMIT_MS = 5_000;
export const TEXT_MAX = 200;
const PAGES_MAX = 50;

export type Notification = { title: string; text: string };

export type NotifyEvent =
  | { kind: "needsYou"; sessionId: string; name: string; toolTitle: string }
  | { kind: "done"; sessionId: string; name: string; turnMs: number };

export type Presence = { visible: boolean; sessionId?: string; at: number };

export type NotifyContext = {
  now: number;
  notify: Settings["notify"];
  presence: Iterable<Presence>;
  lastSentAt?: number;
  minTurnMs?: number;
};

export function cleanText(text: string, max = TEXT_MAX): string {
  const flat = String(text).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").replace(/ {2,}/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : flat;
}

export function isVisible(sessionId: string, presence: Iterable<Presence>, now: number): boolean {
  for (const p of presence) {
    if (p.visible && p.sessionId === sessionId && now - p.at >= 0 && now - p.at < PRESENCE_MS) return true;
  }
  return false;
}

export function decideNotification(event: NotifyEvent, ctx: NotifyContext): Notification | null {
  if (event.kind === "needsYou" ? !ctx.notify.needsYou : !ctx.notify.done) return null;
  if (event.kind === "done" && event.turnMs < (ctx.minTurnMs ?? MIN_TURN_MS)) return null;
  if (isVisible(event.sessionId, ctx.presence, ctx.now)) return null;
  if (ctx.lastSentAt !== undefined && ctx.now - ctx.lastSentAt < THREAD_LIMIT_MS) return null;
  const text = event.kind === "needsYou" ? `Needs you: ${event.toolTitle || "a permission"}` : "Finished";
  return { title: cleanText(event.name || "Podyum"), text: cleanText(text) };
}

export function appleScriptArgs(statement: string, values: string[]): string[] {
  return ["-e", "on run argv", "-e", statement, "-e", "end run", "--", ...values];
}

const DISPLAY = "display notification (item 1 of argv) with title (item 2 of argv)";

export function notificationCommand(
  n: Notification,
  platform: NodeJS.Platform = process.platform,
  find: (bin: string) => string | null = which
): { command: string; args: string[] } | null {
  const title = cleanText(n.title);
  const text = cleanText(n.text);
  if (platform === "darwin") return { command: "/usr/bin/osascript", args: appleScriptArgs(DISPLAY, [text, title]) };
  if (platform === "win32") return null;
  const bin = find("notify-send");
  return bin ? { command: bin, args: ["--", title, text] } : null;
}

export type Sender = (n: Notification) => void;

export const systemSender: Sender = (n) => {
  try {
    const cmd = notificationCommand(n);
    if (!cmd) return;
    const child = execFile(cmd.command, cmd.args, { timeout: 5000, windowsHide: true }, () => {});
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  } catch {
  }
};

export function pushRequest(url: string, n: Notification): { url: string; body: string } | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const topic = u.pathname.split("/").filter(Boolean)[0];
  if (!topic || !/^https?:$/.test(u.protocol)) return null;
  return { url: `${u.origin}/`, body: JSON.stringify({ topic, title: cleanText(n.title), message: cleanText(n.text), tags: ["robot"] }) };
}

export async function sendPush(url: string, n: Notification): Promise<void> {
  const r = pushRequest(url, n);
  if (!r) throw new Error("That is not a topic address.");
  const res = await fetch(r.url, { method: "POST", body: r.body, headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
}

export function senderFromEnv(env: NodeJS.ProcessEnv = process.env): Sender {
  const file = env.PODYUM_NOTIFY_LOG;
  if (file) {
    return (n) => {
      try {
        appendFileSync(file, JSON.stringify(n) + "\n");
      } catch {
      }
    };
  }
  if (env.PODYUM_NOTIFY === "off" || env.NODE_ENV === "test") return () => {};
  return systemSender;
}

export type NotifierOptions = {
  send: Sender;
  notify: () => Settings["notify"];
  now?: () => number;
  minTurnMs?: number;
};

export class Notifier {
  private readonly options: NotifierOptions;
  private readonly pages = new Map<string, Presence>();
  private readonly lastSent = new Map<string, number>();

  constructor(options: NotifierOptions) {
    this.options = options;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  presence(report: PresenceReport): void {
    const now = this.now();
    for (const [page, p] of this.pages) if (now - p.at >= PRESENCE_MS) this.pages.delete(page);
    const page = typeof report.page === "string" && report.page ? report.page.slice(0, 80) : "";
    const entry: Presence = { visible: report.visible === true, at: now };
    if (typeof report.sessionId === "string" && report.sessionId) entry.sessionId = report.sessionId;
    this.pages.delete(page);
    this.pages.set(page, entry);
    while (this.pages.size > PAGES_MAX) this.pages.delete(this.pages.keys().next().value!);
  }

  event(event: NotifyEvent): Notification | null {
    try {
      const now = this.now();
      const n = decideNotification(event, {
        now,
        notify: this.options.notify(),
        presence: this.pages.values(),
        lastSentAt: this.lastSent.get(event.sessionId),
        minTurnMs: this.options.minTurnMs,
      });
      if (!n) return null;
      this.lastSent.set(event.sessionId, now);
      this.options.send(n);
      return n;
    } catch {
      return null;
    }
  }

  forget(sessionId: string): void {
    this.lastSent.delete(sessionId);
  }
}
