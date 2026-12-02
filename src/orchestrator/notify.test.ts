import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appleScriptArgs,
  cleanText,
  decideNotification,
  isVisible,
  MIN_TURN_MS,
  notificationCommand,
  Notifier,
  PRESENCE_MS,
  senderFromEnv,
  systemSender,
  THREAD_LIMIT_MS,
  type Notification,
  type NotifyContext,
  type NotifyEvent,
} from "./notify.ts";

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maestro-not-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const HOSTILE = [
  `" & (do shell script "touch /tmp/pwned") & "`,
  `back\\slash \\" and 'single' and "double"`,
  "line one\nline two\r\nline three",
  "-e 'display dialog \"x\"'",
  "--",
  "$(touch /tmp/pwned) `id` ; rm -rf ~ | cat",
  "tab\there \u0000nul \u001b[31mred",
  "émoji 🎉 日本語",
];

const on = { needsYou: true, done: true };
const ctx = (over: Partial<NotifyContext> = {}): NotifyContext => ({ now: 100_000, notify: on, presence: [], ...over });
const needs: NotifyEvent = { kind: "needsYou", sessionId: "t1", name: "Fix the build", toolTitle: "Run rm" };
const done = (turnMs: number): NotifyEvent => ({ kind: "done", sessionId: "t1", name: "Fix the build", turnMs });

describe("decideNotification", () => {
  test("a thread that waits for a permission, with nobody looking", () => {
    expect(decideNotification(needs, ctx())).toEqual({ title: "Fix the build", text: "Needs you: Run rm" });
    expect(decideNotification({ ...needs, toolTitle: "" }, ctx())?.text).toBe("Needs you: a permission");
    expect(decideNotification({ ...needs, name: "" }, ctx())?.title).toBe("maestro");
  });

  test("a turn notifies only when it ran for 10 seconds or more", () => {
    expect(decideNotification(done(MIN_TURN_MS), ctx())).toEqual({ title: "Fix the build", text: "Finished" });
    expect(decideNotification(done(MIN_TURN_MS - 1), ctx())).toBeNull();
    expect(decideNotification(done(0), ctx())).toBeNull();
    expect(decideNotification(done(500), ctx({ minTurnMs: 200 }))).not.toBeNull();
    // the turn rule is not applied to permissions
    expect(decideNotification(needs, ctx({ minTurnMs: 1e9 }))).not.toBeNull();
  });

  test("the settings switch each kind off on its own", () => {
    expect(decideNotification(needs, ctx({ notify: { needsYou: false, done: true } }))).toBeNull();
    expect(decideNotification(done(60_000), ctx({ notify: { needsYou: false, done: true } }))).not.toBeNull();
    expect(decideNotification(done(60_000), ctx({ notify: { needsYou: true, done: false } }))).toBeNull();
    expect(decideNotification(needs, ctx({ notify: { needsYou: true, done: false } }))).not.toBeNull();
  });

  test("a page that shows the thread, in front, within 20 seconds, means no notification", () => {
    const now = 100_000;
    const at = (age: number, visible = true, sessionId: string | null = "t1") => [{ visible, ...(sessionId ? { sessionId } : {}), at: now - age }];
    expect(decideNotification(needs, ctx({ presence: at(0) }))).toBeNull();
    expect(decideNotification(needs, ctx({ presence: at(PRESENCE_MS - 1) }))).toBeNull();
    expect(decideNotification(needs, ctx({ presence: at(PRESENCE_MS) }))).not.toBeNull();
    expect(decideNotification(needs, ctx({ presence: at(0, false) }))).not.toBeNull();
    expect(decideNotification(needs, ctx({ presence: at(0, true, "t2") }))).not.toBeNull();
    expect(decideNotification(needs, ctx({ presence: at(0, true, null) }))).not.toBeNull();
    // one of several pages is enough
    expect(decideNotification(done(60_000), ctx({ presence: [...at(0, false), ...at(5, true, "t2"), ...at(10)] }))).toBeNull();
    expect(isVisible("t1", at(0), now)).toBe(true);
    expect(isVisible("t1", at(-5), now)).toBe(false); // a report from the future is not trusted
  });

  test("at most one notification per thread per 5 seconds", () => {
    expect(decideNotification(needs, ctx({ lastSentAt: 100_000 - (THREAD_LIMIT_MS - 1) }))).toBeNull();
    expect(decideNotification(needs, ctx({ lastSentAt: 100_000 - THREAD_LIMIT_MS }))).not.toBeNull();
    expect(decideNotification(needs, ctx({ lastSentAt: undefined }))).not.toBeNull();
  });

  test("the text is one line of at most 200 characters", () => {
    const n = decideNotification({ ...needs, name: "a\nb\t\tc ".repeat(100), toolTitle: "x".repeat(500) }, ctx())!;
    expect(n.title).not.toMatch(/[\n\t]/);
    expect(Array.from(n.title).length).toBe(200);
    expect(Array.from(n.text).length).toBe(200);
    expect(n.text.startsWith("Needs you: xxx")).toBe(true);
    expect(n.text.endsWith("…")).toBe(true);
  });
});

describe("cleanText", () => {
  test("control characters and line breaks become single spaces; long text is cut on a character", () => {
    expect(cleanText("a\nb\r\n\tc\u0000d\u001b[0m  e")).toBe("a b c d [0m e");
    expect(cleanText("  padded  ")).toBe("padded");
    expect(cleanText("🎉".repeat(300))).toBe("🎉".repeat(199) + "…");
    expect(cleanText("x".repeat(200))).toBe("x".repeat(200));
  });
});

describe("the command that shows a notification", () => {
  test("macOS: a fixed script; text and title are separate arguments after --", () => {
    for (const hostile of HOSTILE) {
      const cmd = notificationCommand({ title: hostile, text: `Needs you: ${hostile}` }, "darwin")!;
      expect(cmd.command).toBe("/usr/bin/osascript");
      const split = cmd.args.indexOf("--");
      // Everything before -- is the same for every input: nothing of the text is in the script.
      expect(cmd.args.slice(0, split)).toEqual([
        "-e", "on run argv",
        "-e", "display notification (item 1 of argv) with title (item 2 of argv)",
        "-e", "end run",
      ]);
      expect(cmd.args.slice(split + 1)).toEqual([cleanText(`Needs you: ${hostile}`), cleanText(hostile)]);
      for (const arg of cmd.args) expect(arg).not.toMatch(/[\u0000\n\r]/);
    }
  });

  test("other systems: notify-send when it is installed, with -- before the title; nothing otherwise", () => {
    const n: Notification = { title: "-u critical", text: "--help\nmore" };
    expect(notificationCommand(n, "linux", () => "/usr/bin/notify-send")).toEqual({ command: "/usr/bin/notify-send", args: ["--", "-u critical", "--help more"] });
    expect(notificationCommand(n, "linux", () => null)).toBeNull();
    expect(notificationCommand(n, "win32", () => "/x/notify-send")).toBeNull();
  });

  test.skipIf(process.platform !== "darwin")("osascript hands hostile values back unchanged and runs none of them", () => {
    // The same argument builder with a statement that returns its arguments
    // instead of showing them: no notification appears.
    const marker = path.join(tmp, "pwned");
    const values = [...HOSTILE, `" & (do shell script "touch ${marker}") & "`, `"; do shell script "touch ${marker}"; "`].map((v) => v.replace(/\u0000/g, ""));
    for (const value of values) {
      const out = execFileSync(
        "/usr/bin/osascript",
        appleScriptArgs('return "<" & (item 1 of argv) & "|" & (item 2 of argv) & ">"', [value, `title ${value}`]),
        { encoding: "utf8", timeout: 20_000 }
      );
      expect(out).toBe(`<${value}|title ${value}>\n`);
    }
    expect(() => readFileSync(marker)).toThrow();
  }, 60_000);
});

describe("senders", () => {
  test("under a test runner nothing real is shown; a log file records instead", () => {
    // bun sets NODE_ENV=test, and the daemons the tests start inherit it.
    expect(process.env.NODE_ENV).toBe("test");
    expect(senderFromEnv({ NODE_ENV: "test" })).not.toBe(systemSender);
    expect(senderFromEnv({ MAESTRO_NOTIFY: "off" })).not.toBe(systemSender);
    expect(senderFromEnv({})).toBe(systemSender);

    const file = path.join(tmp, "log");
    const send = senderFromEnv({ MAESTRO_NOTIFY_LOG: file });
    expect(send).not.toBe(systemSender);
    send({ title: "a", text: "b" });
    send({ title: 'q"', text: "c\\" });
    expect(readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([{ title: "a", text: "b" }, { title: 'q"', text: "c\\" }]);
    // a log file that cannot be written is ignored
    expect(() => senderFromEnv({ MAESTRO_NOTIFY_LOG: path.join(tmp, "no", "dir", "log") })({ title: "a", text: "b" })).not.toThrow();
  });
});

describe("Notifier", () => {
  function make(notify = { needsYou: true, done: true }) {
    const sent: Notification[] = [];
    const clock = { now: 1_000_000 };
    const settings = { notify };
    const notifier = new Notifier({ send: (n) => sent.push(n), notify: () => settings.notify, now: () => clock.now });
    return { sent, clock, settings, notifier };
  }

  test("presence reports hide a thread for 20 seconds, per page", () => {
    const { sent, clock, notifier } = make();
    notifier.presence({ visible: true, sessionId: "t1", page: "a" });
    expect(notifier.event(needs)).toBeNull();
    // another page in the background does not undo it
    notifier.presence({ visible: false, sessionId: "t1", page: "b" });
    expect(notifier.event(needs)).toBeNull();
    // the same page moving to another thread does
    notifier.presence({ visible: true, sessionId: "t2", page: "a" });
    expect(notifier.event(needs)).toEqual({ title: "Fix the build", text: "Needs you: Run rm" });
    expect(sent).toHaveLength(1);

    clock.now += THREAD_LIMIT_MS;
    notifier.presence({ visible: true, sessionId: "t1" });
    clock.now += PRESENCE_MS - 1;
    expect(notifier.event(needs)).toBeNull();
    clock.now += 1;
    expect(notifier.event(needs)).not.toBeNull();
    // a page that says it is hidden replaces its own earlier report
    clock.now += THREAD_LIMIT_MS;
    notifier.presence({ visible: true, sessionId: "t1" });
    notifier.presence({ visible: false, sessionId: "t1" });
    expect(notifier.event(needs)).not.toBeNull();
    expect(sent).toHaveLength(3);
  });

  test("one notification per thread per 5 seconds, counted per thread; settings are read each time", () => {
    const { sent, clock, settings, notifier } = make();
    expect(notifier.event(needs)).not.toBeNull();
    expect(notifier.event(done(60_000))).toBeNull();
    expect(notifier.event({ ...needs, sessionId: "t2" })).not.toBeNull();
    clock.now += THREAD_LIMIT_MS;
    expect(notifier.event(done(60_000))).toEqual({ title: "Fix the build", text: "Finished" });
    expect(sent).toHaveLength(3);

    clock.now += THREAD_LIMIT_MS;
    settings.notify = { needsYou: false, done: false };
    expect(notifier.event(needs)).toBeNull();
    expect(notifier.event(done(60_000))).toBeNull();
    settings.notify = { needsYou: true, done: false };
    expect(notifier.event(needs)).not.toBeNull();
    // a suppressed event does not start the 5 seconds
    notifier.forget("t1");
    expect(notifier.event(needs)).not.toBeNull();
    expect(sent).toHaveLength(5);
  });

  test("a sender that throws is ignored", () => {
    const notifier = new Notifier({ send: () => { throw new Error("no display"); }, notify: () => ({ needsYou: true, done: true }) });
    expect(() => notifier.event(needs)).not.toThrow();
  });
});
