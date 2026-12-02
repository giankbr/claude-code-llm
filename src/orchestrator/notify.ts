/**
 * System notifications: the daemon tells the user when a thread needs them or
 * finished while they were not looking (see CONTRACT.md, "Notifications").
 *
 * `decideNotification` holds the rules and touches nothing. `Notifier` keeps
 * what the rules need (who reported being visible, when each thread last
 * notified) and hands a decision to a sender. The real sender runs
 * `osascript` / `notify-send` with the text as arguments, never as part of a
 * script or a shell string.
 */
import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { which } from "./core/catalog.ts";
import type { PresenceReport, Settings } from "./protocol.ts";

/** A page's report counts this long. */
export const PRESENCE_MS = 20_000;
/** A turn shorter than this ends without a notification. */
export const MIN_TURN_MS = 10_000;
/** At most one notification per thread in this time. */
export const THREAD_LIMIT_MS = 5_000;
export const TEXT_MAX = 200;
/** Pages remembered at once; the oldest report goes first. */
const PAGES_MAX = 50;

export type Notification = { title: string; text: string };

/** What happened in a thread. `name` is what the user calls the thread. */
export type NotifyEvent =
  | { kind: "needsYou"; sessionId: string; name: string; toolTitle: string }
  | { kind: "done"; sessionId: string; name: string; turnMs: number };

/** One page's last report, with the time it arrived. */
export type Presence = { visible: boolean; sessionId?: string; at: number };

export type NotifyContext = {
  now: number;
  notify: Settings["notify"];
  /** The last report of every page. */
  presence: Iterable<Presence>;
  /** When this thread last notified, if it did. */
  lastSentAt?: number;
  minTurnMs?: number;
};

/** One line of at most `TEXT_MAX` chars: control characters and line breaks become spaces. */
export function cleanText(text: string, max = TEXT_MAX): string {
  // eslint-disable-next-line no-control-regex
  const flat = String(text).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ").replace(/ {2,}/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : flat;
}

/** True when a page said, recently enough, that it is in front and shows this thread. */
export function isVisible(sessionId: string, presence: Iterable<Presence>, now: number): boolean {
  for (const p of presence) {
    if (p.visible && p.sessionId === sessionId && now - p.at >= 0 && now - p.at < PRESENCE_MS) return true;
  }
  return false;
}

/** The notification to show for `event`, or null when the rules say none. */
export function decideNotification(event: NotifyEvent, ctx: NotifyContext): Notification | null {
  if (event.kind === "needsYou" ? !ctx.notify.needsYou : !ctx.notify.done) return null;
  if (event.kind === "done" && event.turnMs < (ctx.minTurnMs ?? MIN_TURN_MS)) return null;
  if (isVisible(event.sessionId, ctx.presence, ctx.now)) return null;
  if (ctx.lastSentAt !== undefined && ctx.now - ctx.lastSentAt < THREAD_LIMIT_MS) return null;
  const text = event.kind === "needsYou" ? `Needs you: ${event.toolTitle || "a permission"}` : "Finished";
  return { title: cleanText(event.name || "maestro"), text: cleanText(text) };
}

// ---- sending -------------------------------------------------------------------

/**
 * `osascript` arguments that run one AppleScript statement with `values` as
 * its `argv`. The values travel as separate process arguments after `--`, so
 * nothing in them is read as AppleScript or as an option.
 */
export function appleScriptArgs(statement: string, values: string[]): string[] {
  return ["-e", "on run argv", "-e", statement, "-e", "end run", "--", ...values];
}

const DISPLAY = "display notification (item 1 of argv) with title (item 2 of argv)";

/** The program and arguments that show `n` on this system, or null when there is no way to. */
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

/** Shows a real system notification. A failure is ignored. */
export const systemSender: Sender = (n) => {
  try {
    const cmd = notificationCommand(n);
    if (!cmd) return;
    const child = execFile(cmd.command, cmd.args, { timeout: 5000, windowsHide: true }, () => {});
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  } catch {
    // no notification is not worth a failure
  }
};

/**
 * The sender for this process: `MAESTRO_NOTIFY_LOG=<file>` appends each
 * notification to that file as a JSON line instead of showing it (tests);
 * `MAESTRO_NOTIFY=off`, or running under a test runner, shows nothing.
 */
export function senderFromEnv(env: NodeJS.ProcessEnv = process.env): Sender {
  const file = env.MAESTRO_NOTIFY_LOG;
  if (file) {
    return (n) => {
      try {
        appendFileSync(file, JSON.stringify(n) + "\n");
      } catch {
        // ignored like any failure to notify
      }
    };
  }
  if (env.MAESTRO_NOTIFY === "off" || env.NODE_ENV === "test") return () => {};
  return systemSender;
}

export type NotifierOptions = {
  send: Sender;
  /** The current `settings.notify`. */
  notify: () => Settings["notify"];
  now?: () => number;
  minTurnMs?: number;
};

/** Presence reports, the per-thread limit, and the hand-off to the sender. */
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

  /** A page says whether it is in front and which thread it shows. */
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

  /** Something happened in a thread: notify when the rules say so. Never throws. */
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

  /** The thread is gone. */
  forget(sessionId: string): void {
    this.lastSent.delete(sessionId);
  }
}
