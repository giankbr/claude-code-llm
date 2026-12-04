import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AgentSession } from "./session.ts";
import { AcpSession, type TurnEnd } from "./acp-session.ts";
import { listAgents, pinClaudeAccount, resolveAcpLaunch } from "./catalog.ts";
import { checkPromptImages } from "./images.ts";
import { searchThreads } from "./search.ts";
import { ThreadStore, type LoadedSession } from "./store.ts";
import { Thread } from "./thread.ts";
import { resolvePromptFiles } from "../files.ts";
import { Notifier, sendPush, senderFromEnv, type Sender } from "../notify.ts";
import type { AgentInfo, PlanUsage, PresenceReport, PromptResult, Role, SearchMatch, SessionMeta, Settings, SpawnOptions, TaskLink } from "../protocol.ts";
import os from "node:os";
import { parseLimits } from "./limits.ts";
import { changedPaths, feedbackPrompt, handoffPreface, lastAgentText, lastUserText, mentionedRole, pickRole, reviewIsClean, reviewTask, rolePreface } from "./roles.ts";
import { CHECK_ROUNDS, CHECK_TIMEOUT_MS, checkFixPrompt, detectCheck, formatCommand, outputTail, runCommand } from "../checks.ts";
import { buildPrompt, planAt, specOf } from "./plan.ts";
import { firstSeen, prNews, prNewsPrompt } from "./prwatch.ts";
import { prDetails } from "../gitlog.ts";
import { AutomationStore, isDue, type Automation } from "./automations.ts";
import { AUTOMATIONS_PATH, QUEUE_PATH, BIN_DIR, COUNTER_PATH, SETTINGS_PATH, SHELL, SOCKET_PATH, STATE_DIR, THREADS_DIR } from "../paths.ts";
import { SettingsStore } from "../settings.ts";
import { withChrome, browserMode } from "../agentbrowser.ts";
import { latestCodexLimits } from "../usage.ts";
import { aiTitle } from "./titles.ts";
import { limitHit } from "./fallback.ts";
import { PanelBroker } from "./panel.ts";
import { QueueStore, type QueueState } from "./queue.ts";
import { createWorktree, repoRoot } from "../git.ts";
import { listClaudeConversations, readClaudeConversation, type ClaudeConversation } from "../claudehistory.ts";
import { dropCheckpoints, takeCheckpoint } from "../workspace.ts";

export const NAME_MAX = 120;

function frameReport(from: Session, text: string): string {
  const label = from.name ? `${from.id} ${from.name}` : from.id;
  return `\n<podyum from="${label}">\n${text}\n</podyum>\n`;
}

export type Session = AgentSession | AcpSession;

const PRESETS: Record<string, { command: string; args: string[] }> = {
  claude: { command: "claude", args: [] },
  codex: { command: "codex", args: [] },
  opencode: { command: "opencode", args: [] },
  bash: { command: SHELL, args: [] },
};

const CLAUDE_SESSION_FLAGS = new Set(["--session-id", "--resume", "-r", "--continue", "-c"]);

export type ManagerOptions = {
  notify?: Sender;
};

function minTurnMs(): number | undefined {
  const raw = process.env.PODYUM_NOTIFY_MIN_TURN_MS;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

const QUEUE_TICK_MS = Number(process.env.PODYUM_QUEUE_TICK_MS) || 5000;

type Cycle = { rounds: number; paths: string[]; reviewed: boolean; fixing: boolean };

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private counter = 0;
  private readonly store: ThreadStore;
  private readonly settingsStore: SettingsStore;
  private readonly notifier: Notifier;
  private readonly cycles = new Map<string, Cycle>();
  private readonly followUps = new Map<string, { text: string; cycle: Cycle }[]>();

  constructor(options: ManagerOptions = {}) {
    if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    this.settingsStore = new SettingsStore(SETTINGS_PATH);
    const local = options.notify ?? senderFromEnv();
    this.notifier = new Notifier({
      send: (n) => {
        local(n);
        const push = this.settingsStore.get().notify.push;
        if (push) void sendPush(push, n).catch(() => {});
      },
      notify: () => this.settingsStore.get().notify,
      minTurnMs: minTurnMs(),
    });
    pinClaudeAccount(this.settingsStore.get().claudeAccount);
    this.counter = this.loadCounter();
    this.store = new ThreadStore(THREADS_DIR, (id) => {
      const session = this.sessions.get(id);
      return session instanceof AcpSession ? session.record() : undefined;
    });
    this.loadStored();
    setInterval(() => void this.runDueAutomations(), 30_000).unref();
    setInterval(() => void this.lookAtPullRequests(), 120_000).unref();
    setInterval(() => void this.queueTick(), QUEUE_TICK_MS).unref();
  }

  private loadStored(): void {
    for (const stored of this.store.load()) {
      try {
        this.adopt(this.restore(stored));
      } catch (err) {
        console.error(`[podyum] skipped stored thread ${stored.meta.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (this.store.highestId > this.counter) {
      this.counter = this.store.highestId;
      this.saveCounter();
    }
  }

  private restore(stored: LoadedSession): AcpSession {
    const { meta } = stored;
    const agent = meta.agent;
    return new AcpSession({
      id: meta.id,
      agent,
      command: meta.command,
      args: meta.args,
      custom: meta.custom,
      cwd: meta.cwd,
      name: meta.name,
      parentId: meta.parentId,
      group: meta.group,
      git: meta.git,
      task: meta.task,
      preface: meta.preface,
      env: this.sessionEnv(meta.id),
      relaunch: meta.custom ? undefined : () => resolveAcpLaunch(agent),
      mcpServers: this.mcpServers,
      browserMode: this.browserMode,
      checkpoint: takeCheckpoint,
      restored: {
        thread: Thread.restore(stored.thread),
        createdAt: meta.createdAt,
        lastDataAt: meta.lastDataAt,
        exitCode: meta.exitCode,
        acpSessionId: stored.acpSessionId,
        renamed: meta.renamed,
        pinned: meta.pinned,
        snoozed: meta.snoozed,
        mcpOff: meta.mcpOff,
        browserOn: meta.browserOn,
        panelOn: meta.panelOn,
        prWatch: meta.prWatch,
        archived: meta.archived,
      },
    });
  }

  private adopt(session: Session): void {
    this.sessions.set(session.id, session);
    if (session instanceof AcpSession) {
      const id = session.id;
      session.on("change", () => this.store.schedule(id));
      session.on("turn", () => void this.store.flush(id));
      session.on("exit", () => void this.store.flush(id));
      this.store.schedule(id);
      session.on("needs", (toolTitle: string) => {
        if (this.sessions.get(id) !== session) return;
        this.notifier.event({ kind: "needsYou", sessionId: id, name: this.displayName(session), toolTitle });
      });
      session.on("turn", (end?: TurnEnd) => {
        if (!end || end.outcome === "cancelled" || !end.idle || this.sessions.get(id) !== session) return;
        if (session.task && session.task.kind !== "handoff") return;
        this.notifier.event({ kind: "done", sessionId: id, name: this.displayName(session), turnMs: end.ms });
      });
      session.on("turn", (end?: TurnEnd) => {
        if (end?.outcome === "ended" && this.sessions.get(id) === session) this.giveTitle(session);
        if (end && end.outcome !== "cancelled" && end.idle && this.sessions.get(id) === session) setImmediate(() => void this.fallBack(session));
      });
      session.on("turn", (end?: TurnEnd) => {
        if (!end || !end.idle || this.sessions.get(id) !== session) return;
        setImmediate(() => {
          if (this.sessions.get(id) !== session) return;
          if (session.task && session.task.kind !== "handoff") this.taskEnded(session, end);
          else this.threadTurnEnded(session, end);
        });
      });
    }
    if (session.parentId && !(session instanceof AgentSession && session.attachedTo)) {
      session.on("exit", (code: number) => {
        if (this.sessions.get(session.id) !== session) return;
        const label = session.name ? `${session.id} ${session.name}` : session.id;
        this.deliver(session.parentId!, `\n<podyum from="${label}" event="exit" code="${code}"/>\n`, true);
      });
    }
  }

  private readonly titled = new Set<string>();

  private async fallBack(session: AcpSession): Promise<void> {
    const to = this.settingsStore.get().fallback;
    if (!to || to === session.agent || this.sessions.get(session.id) !== session) return;
    if (session.task && session.task.kind !== "handoff") return;
    if (session.thread.activeTurn || session.thread.queue.length) return;
    const hit = limitHit(session.thread.items);
    const ask = hit && lastUserText(session.thread.items);
    if (!hit || !ask) return;
    const agent = (await listAgents()).find((a) => a.id === to);
    if (!agent?.available) {
      session.thread.notice("info", `${session.agent} hit a limit. ${agent?.name ?? to} is set to take over but is not available.`);
      return;
    }
    try {
      const next = await this.handoff(session.id, to);
      next.thread.notice("info", `${session.agent} hit a limit, so ${next.agent} took over and got your last message again.`);
      next.prompt(ask);
      this.notifier.event({ kind: "needsYou", sessionId: next.id, name: this.displayName(next), toolTitle: `${session.agent} hit a limit, ${next.agent} took over` });
    } catch (err) {
      session.thread.notice("info", `Could not move to ${to}: ${err instanceof Error ? err.message : err}`);
    }
  }

  private giveTitle(session: AcpSession): void {
    if (process.env.NODE_ENV === "test" || this.settingsStore.get().titles === "first") return;
    if (session.task && session.task.kind !== "handoff") return;
    if (session.thread.title || session.name || this.titled.has(session.id) || session.thread.userTurns() > 3) return;
    const first = session.thread.items.find((i) => i.kind === "message" && i.role === "user" && i.text.trim());
    if (!first || first.kind !== "message") return;
    this.titled.add(session.id);
    void aiTitle(first.text, lastAgentText(session.thread.items)).then((t) => {
      if (t && this.sessions.get(session.id) === session && !session.name) session.thread.nameIfUntitled(t);
    });
  }

  private displayName(session: AcpSession): string {
    const meta = session.meta();
    return meta.title || meta.name || meta.agent;
  }

  private readonly mcpServers = () => withChrome(this.settingsStore.get());
  private readonly browserMode = () => browserMode(this.settingsStore.get());

  private loadCounter(): number {
    try {
      const raw = JSON.parse(readFileSync(COUNTER_PATH, "utf8")) as { counter?: number };
      return typeof raw.counter === "number" ? raw.counter : 0;
    } catch {
      return 0;
    }
  }

  private saveCounter(): void {
    try {
      writeFileSync(COUNTER_PATH, JSON.stringify({ counter: this.counter }));
    } catch {
    }
  }

  private nextId(): string {
    do this.counter += 1;
    while (this.sessions.has(`t${this.counter}`));
    this.saveCounter();
    return `t${this.counter}`;
  }

  private resolve(options: SpawnOptions): { agent: string; command: string; args: string[] } {
    if (options.command) {
      return {
        agent: options.agent || options.command,
        command: options.command,
        args: options.args || [],
      };
    }
    const name = options.agent || "bash";
    const preset = PRESETS[name];
    if (!preset) {
      throw new Error(
        `Unknown agent "${name}". Presets: ${Object.keys(PRESETS).join(", ")}. Or pass a raw command.`
      );
    }
    const args = [...preset.args, ...(options.args || [])];
    if (name === "claude" && !args.some((a) => CLAUDE_SESSION_FLAGS.has(a))) {
      args.push("--session-id", randomUUID());
    }
    return { agent: name, command: preset.command, args };
  }

  private sessionEnv(id: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...(extra || {}),
      PODYUM_SESSION: id,
      PODYUM_SOCKET: SOCKET_PATH,
      PODYUM_STATE: STATE_DIR,
      PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH || ""}`,
    };
  }

  async spawn(options: SpawnOptions): Promise<Session> {
    if (options.attachedTo) return this.spawnAttached(options);
    const session = options.transport === "acp" ? await this.spawnAcp(options) : this.spawnPty(options);
    this.adopt(session);
    return session;
  }

  private threadFor(id: string): Session {
    const thread = this.need(id);
    if (thread instanceof AgentSession && thread.attachedTo) throw new Error("That is a terminal, not a thread");
    return thread;
  }

  private spawnAttached(options: SpawnOptions): AgentSession {
    if (options.transport === "acp") throw new Error("Only a terminal can be attached to a thread");
    const thread = this.threadFor(options.attachedTo!);
    const session = this.spawnPty({
      ...options,
      cwd: thread.git?.worktree ?? thread.cwd,
      parentId: undefined,
      git: undefined,
      prompt: undefined,
    });
    this.adopt(session);
    return session;
  }

  terminal(threadId: string): AgentSession {
    this.threadFor(threadId);
    let running: AgentSession | undefined;
    for (const s of [...this.sessions.values()]) {
      if (!(s instanceof AgentSession) || s.attachedTo !== threadId) continue;
      if (s.status !== "exited") running ??= s;
      else this.discard(s);
    }
    return running ?? this.spawnAttached({ agent: "bash", attachedTo: threadId, name: "Terminal" });
  }

  newTerminal(threadId: string): AgentSession {
    this.threadFor(threadId);
    for (const s of [...this.sessions.values()]) {
      if (s instanceof AgentSession && s.attachedTo === threadId && s.status === "exited") this.discard(s);
    }
    return this.spawnAttached({ agent: "bash", attachedTo: threadId, name: "Terminal" });
  }

  private discard(session: AgentSession): void {
    this.sessions.delete(session.id);
    session.kill("SIGTERM");
    session.dispose();
  }

  private spawnPty(options: SpawnOptions): AgentSession {
    const { agent, command, args } = this.resolve(options);
    const id = this.nextId();
    const session = new AgentSession({
      id,
      agent,
      command,
      args,
      cwd: options.cwd || process.cwd(),
      name: options.name,
      parentId: options.parentId,
      git: options.git,
      attachedTo: options.attachedTo,
      cols: options.cols || 120,
      rows: options.rows || 32,
      env: { ...this.sessionEnv(id, options.env), TERM: "xterm-256color" },
    });
    const first = options.prompt?.trim();
    if (first) {
      let sent = false;
      const type = () => {
        if (sent || session.status === "exited") return;
        sent = true;
        session.write(first + "\r");
      };
      session.once("data", () => setTimeout(type, 300).unref());
      setTimeout(type, 3000).unref();
    }
    return session;
  }

  private async spawnAcp(options: SpawnOptions, extra: { task?: TaskLink; preface?: string; model?: string } = {}): Promise<AcpSession> {
    const agent = options.agent || options.command;
    if (!agent) throw new Error("No agent given");
    const launch = options.command
      ? { command: options.command, args: options.args || [] }
      : await resolveAcpLaunch(agent);
    const id = this.nextId();
    return new AcpSession({
      id,
      agent,
      command: launch.command,
      args: launch.args,
      custom: !!options.command,
      relaunch: options.command ? undefined : () => resolveAcpLaunch(agent),
      cwd: options.cwd || process.cwd(),
      name: options.name,
      parentId: options.parentId,
      group: options.group,
      git: options.git,
      prompt: options.prompt,
      task: extra.task,
      preface: extra.preface,
      model: extra.model,
      env: this.sessionEnv(id, options.env),
      mcpServers: this.mcpServers,
      browserMode: this.browserMode,
      checkpoint: takeCheckpoint,
    });
  }

  private prLooking = false;

  async watchPr(id: string, on: unknown): Promise<void> {
    const session = this.acp(id);
    if (on !== true) { session.setPrWatch(undefined); return; }
    const r = await prDetails(session.cwd);
    if (!r.pr) throw new Error(r.reason || "This thread's branch has no pull request.");
    session.setPrWatch(firstSeen(r.pr, Date.now()));
    session.thread.notice("info", `Watching pull request #${r.pr.number}. ${session.agent} is told when a check fails or someone comments.`);
  }

  private async lookAtPullRequests(): Promise<void> {
    if (this.prLooking) return;
    this.prLooking = true;
    try {
      for (const s of this.sessions.values()) {
        if (!(s instanceof AcpSession) || !s.prWatch || s.thread.activeTurn) continue;
        const r = await prDetails(s.cwd).catch(() => undefined);
        if (!r?.pr || !s.prWatch) continue;
        if (r.pr.state.toLowerCase() !== "open") {
          s.setPrWatch(undefined);
          s.thread.notice("info", `Stopped watching pull request #${r.pr.number}: it is ${r.pr.state.toLowerCase()}.`);
          continue;
        }
        const { news, seen } = prNews(r.pr, s.prWatch);
        s.setPrWatch(seen);
        if (news && this.sessions.get(s.id) === s) {
          try { s.prompt(prNewsPrompt(r.pr, news)); } catch (err) { s.thread.notice("info", `Could not tell ${s.agent} about the pull request: ${err instanceof Error ? err.message : err}`); }
        }
      }
    } finally {
      this.prLooking = false;
    }
  }

  private readonly queueStore = new QueueStore(QUEUE_PATH);
  private readonly afterBusy = new Set<string>();
  private queueCalm = 0;
  private queueTicking = false;
  private queueEnded = 0;

  queue(): QueueState { return this.queueStore.get(); }
  queueAdd(input: unknown): QueueState { this.queueStore.add(input); void this.queueTick(); return this.queue(); }
  queueRemove(id: unknown): QueueState { if (typeof id === "string") this.queueStore.remove(id); return this.queue(); }
  queueMove(id: unknown, by: unknown): QueueState { if (typeof id === "string" && (by === 1 || by === -1)) this.queueStore.move(id, by); return this.queue(); }
  queueClear(): QueueState { this.queueStore.clear(); return this.queue(); }
  queueRun(on: unknown): QueueState {
    this.queueStore.setRunning(on === true);
    if (on === true) this.queueEnded = 0;
    void this.queueTick();
    return this.queue();
  }

  private settled(s: AcpSession): boolean {
    if (s.status === "starting" || s.thread.activeTurn || s.thread.queue.length || this.afterBusy.has(s.id) || this.followUps.get(s.id)?.length) return false;
    if (s.status === "exited") return true;
    if (s.meta().agentState === "blocked") return false;
    return ![...this.sessions.values()].some((x) => x instanceof AcpSession && x.task?.of === s.id && x.task.kind !== "handoff" && x.status !== "exited");
  }

  private async queueTick(): Promise<void> {
    if (this.queueTicking) return;
    this.queueTicking = true;
    try {
      let cur = this.queueStore.current();
      if (cur) {
        let id = cur.threadId;
        for (let hop = 0; id && hop < 10; hop++) {
          const moved = [...this.sessions.values()].find((x) => x instanceof AcpSession && x.task?.kind === "handoff" && x.task.of === id);
          if (!moved) break;
          id = moved.id;
        }
        if (id !== cur.threadId) this.queueStore.update(cur.id, { threadId: id });
        const s = id ? this.sessions.get(id) : undefined;
        if (!(s instanceof AcpSession)) {
          this.queueStore.update(cur.id, { status: "stopped", error: "The thread was removed.", endedAt: Date.now() });
          cur = undefined;
        } else if (this.settled(s)) {
          if (++this.queueCalm >= 2) {
            const last = s.thread.items.at(-1);
            const error = s.thread.error || (last?.kind === "notice" && last.level === "error" ? last.text : undefined);
            this.queueStore.update(cur.id, { status: error ? "failed" : "done", ...(error ? { error: error.slice(0, 300) } : {}), endedAt: Date.now() });
            this.queueEnded++;
            this.queueCalm = 0;
            cur = undefined;
          }
        } else this.queueCalm = 0;
      }
      if (cur || !this.queueStore.running) return;
      const next = this.queueStore.next();
      if (!next) {
        this.queueStore.setRunning(false);
        if (this.queueEnded) this.notifier.event({ kind: "done", sessionId: "queue", name: "Queue", turnMs: Number.MAX_SAFE_INTEGER });
        this.queueEnded = 0;
        return;
      }
      try {
        let git;
        if (next.worktree) {
          const repo = repoRoot(next.cwd);
          if (!repo) throw new Error(`${next.cwd} is not inside a git repository, so it cannot get its own worktree.`);
          git = createWorktree(repo, Math.random().toString(36).slice(2, 8), undefined);
        }
        const session = await this.spawn({ agent: next.agent, cwd: git?.worktree ?? next.cwd, git, transport: "acp", prompt: next.text });
        this.queueStore.update(next.id, { status: "running", threadId: session.id });
        this.queueCalm = 0;
      } catch (err) {
        this.queueStore.update(next.id, { status: "failed", error: err instanceof Error ? err.message : String(err), endedAt: Date.now() });
        this.queueEnded++;
        setImmediate(() => void this.queueTick());
      }
    } finally {
      this.queueTicking = false;
    }
  }

  private readonly automationStore = new AutomationStore(AUTOMATIONS_PATH);
  private readonly automationsRunning = new Set<string>();

  automations(): Automation[] { return this.automationStore.all(); }
  saveAutomation(input: unknown): Automation { return this.automationStore.save(input); }
  removeAutomation(id: unknown): void { if (typeof id === "string") this.automationStore.remove(id); }

  async runAutomation(id: unknown): Promise<AcpSession> {
    const a = typeof id === "string" ? this.automationStore.get(id) : undefined;
    if (!a) throw new Error("That automation is gone.");
    if (this.automationsRunning.has(a.id)) throw new Error("It is starting already.");
    const last = a.lastThreadId ? this.sessions.get(a.lastThreadId) : undefined;
    if (last instanceof AcpSession && last.thread.activeTurn) throw new Error(`Its last run (${last.id}) is still working.`);
    this.automationsRunning.add(a.id);
    try {
      if (!existsSync(a.cwd)) throw new Error(`The folder is gone: ${a.cwd}.`);
      const session = await this.spawn({ agent: a.agent, cwd: a.cwd, name: a.name, transport: "acp", prompt: a.prompt });
      this.automationStore.ran(a.id, { threadId: session.id });
      return session as AcpSession;
    } catch (err) {
      this.automationStore.ran(a.id, { error: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      this.automationsRunning.delete(a.id);
    }
  }

  private async runDueAutomations(): Promise<void> {
    const now = Date.now();
    for (const a of this.automationStore.all()) {
      if (!isDue(a, now)) continue;
      const last = a.lastThreadId ? this.sessions.get(a.lastThreadId) : undefined;
      if (last instanceof AcpSession && last.thread.activeTurn) continue;
      const full = await this.planNearlyUsed(a.agent);
      if (full) { this.automationStore.ran(a.id, { error: `Skipped this run: ${full}` }); continue; }
      await this.runAutomation(a.id).catch(() => {});
    }
  }

  private async planNearlyUsed(agent: string): Promise<string | undefined> {
    const usage = (await this.limits().catch(() => [] as PlanUsage[])).find((u) => u.agent === agent);
    const hot = usage?.limits.find((l) => l.used >= 90);
    return hot ? `${usage!.name} ${hot.label} is at ${Math.round(hot.used)}%.` : undefined;
  }

  private threadHolding(acpSessionId: string): AcpSession | undefined {
    for (const s of this.sessions.values()) {
      if (s instanceof AcpSession && s.record().acpSessionId === acpSessionId) return s;
    }
    return undefined;
  }

  async claudeHistory(): Promise<ClaudeConversation[]> {
    const list = await listClaudeConversations();
    for (const c of list) {
      const thread = this.threadHolding(c.sessionId);
      if (thread) c.threadId = thread.id;
    }
    return list;
  }

  async importClaude(sessionId: unknown): Promise<AcpSession> {
    if (typeof sessionId !== "string" || !sessionId) throw new Error("No conversation given");
    const have = this.threadHolding(sessionId);
    if (have) return have;
    const log = await readClaudeConversation(sessionId);
    if (!log || !log.items.length) throw new Error("That conversation was not found in the Claude CLI logs.");
    if (!log.cwd || !existsSync(log.cwd)) throw new Error(`The folder of that conversation is gone: ${log.cwd || "unknown"}.`);
    const launch = await resolveAcpLaunch("claude");
    const again = this.threadHolding(sessionId);
    if (again) return again;
    const last = log.items[log.items.length - 1]!;
    const session = this.restore({
      meta: { id: this.nextId(), agent: "claude", command: launch.command, args: launch.args, cwd: log.cwd, name: log.title || undefined, createdAt: log.firstAt || Date.now(), lastDataAt: log.lastAt || undefined, exitCode: 0 },
      acpSessionId: sessionId,
      thread: { rev: last.rev, seq: last.rev, items: log.items, configOptions: [], queue: [], commands: [], toolIds: [] },
    });
    this.adopt(session);
    return session;
  }

  private limitsCache?: { at: number; value: PlanUsage[] };
  private limitsRun?: Promise<PlanUsage[]>;

  limits(refresh = false): Promise<PlanUsage[]> {
    if (!refresh && this.limitsCache && Date.now() - this.limitsCache.at < 180_000) return Promise.resolve(this.limitsCache.value);
    this.limitsRun ??= (async () => {
      const all = await listAgents();
      const agents = all.filter((a) => a.transport === "acp" && (a.id === "claude" || a.login !== undefined) && !a.hidden);
      const value = await Promise.all(agents.map((a) => this.limitsOf(a)));
      const codex = all.find((a) => a.id === "codex" && a.available && !a.hidden);
      const codexLimits = codex ? await latestCodexLimits().catch(() => []) : [];
      if (codex && codexLimits.length) value.push({ agent: "codex", name: codex.name, detail: "from its latest session", limits: codexLimits, at: Date.now() });
      this.limitsCache = { at: Date.now(), value };
      return value;
    })().finally(() => { this.limitsRun = undefined; });
    return this.limitsRun;
  }

  private async limitsOf(agent: AgentInfo): Promise<PlanUsage> {
    const base = { agent: agent.id, name: agent.name, ...(agent.detail ? { detail: agent.detail } : {}), limits: [], at: Date.now() };
    if (!agent.available) return { ...base, error: agent.reason || "Not available" };
    let session: AcpSession | undefined;
    try {
      const launch = await resolveAcpLaunch(agent.id);
      const id = `usage-${agent.id}`;
      session = new AcpSession({ id, agent: agent.id, command: launch.command, args: launch.args, cwd: os.homedir(), env: this.sessionEnv(id), prompt: "/usage", startTimeoutMs: 60_000 });
      const s = session;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 75_000);
        timer.unref();
        const done = () => { clearTimeout(timer); resolve(); };
        s.once("turn", done);
        s.once("exit", done);
      });
      const error = session.thread.error;
      const answer = lastAgentText(session.thread.items);
      const parsed = parseLimits(answer);
      if (parsed.limits.length) return { ...base, ...parsed, at: Date.now() };
      return { ...base, ...parsed, error: error || (answer ? "This account reports no plan limits." : "Claude did not answer in time.") };
    } catch (err) {
      return { ...base, error: err instanceof Error ? err.message : String(err) };
    } finally {
      session?.kill("SIGTERM");
    }
  }

  private roles(): Role[] {
    return this.settingsStore.get().roles ?? [];
  }

  private threadOf(session: AcpSession): AcpSession {
    if (!session.task || session.task.kind === "handoff") return session;
    const owner = this.sessions.get(session.task.of);
    return owner instanceof AcpSession ? owner : session;
  }

  async delegate(id: string, roleId: string, text: string, files?: unknown, kind: "delegate" | "review" = "delegate"): Promise<AcpSession> {
    const thread = this.threadOf(this.acp(id));
    const role = this.roles().find((r) => r.id === roleId);
    if (!role) throw new Error(`There is no role "${roleId}". Add it in Settings → Agents.`);
    if (!text.trim()) throw new Error("The message is empty");
    const checked = await resolvePromptFiles(thread.workDir, files);
    const session = await this.spawnAcp(
      { agent: role.agent, cwd: thread.workDir, name: role.name, transport: "acp" },
      { task: { of: thread.id, kind, role: role.id }, preface: rolePreface(role, thread.agent, thread.thread.items), model: role.model }
    );
    this.adopt(session);
    session.prompt(text.trim(), checked);
    return session;
  }

  private sendFollowUp(thread: AcpSession, text: string, cycle: Cycle): boolean {
    const list = this.followUps.get(thread.id) ?? [];
    const entry = { text: text.trim(), cycle };
    list.push(entry);
    if (list.length > 4) list.shift();
    this.followUps.set(thread.id, list);
    try {
      thread.prompt(text);
      return true;
    } catch {
      list.splice(list.indexOf(entry), 1);
      return false;
    }
  }

  private takeFollowUp(session: AcpSession): Cycle | undefined {
    const list = this.followUps.get(session.id);
    if (!list?.length) return undefined;
    const asked = lastUserText(session.thread.items);
    const at = list.findIndex((f) => f.text === asked);
    if (at < 0) return undefined;
    const [hit] = list.splice(at, 1);
    if (!list.length) this.followUps.delete(session.id);
    return hit!.cycle;
  }

  private taskEnded(session: AcpSession, end: TurnEnd): void {
    const task = session.task!;
    const first = session.thread.userTurns() <= 1;
    if (first) session.kill("SIGTERM");
    if (task.kind !== "review" || !first || end.outcome !== "ended") return;
    if (this.settingsStore.get().team?.sendBack === false) return;
    const thread = this.sessions.get(task.of);
    if (!(thread instanceof AcpSession)) return;
    const role = this.roles().find((r) => r.id === task.role);
    const answer = lastAgentText(session.thread.items);
    const prompt = feedbackPrompt(role?.name ?? "the reviewer", session.agent, answer);
    if (!prompt) {
      if (!reviewIsClean(answer)) thread.thread.notice("info", "The review found only minor points, so nothing was sent back.");
      return;
    }
    const cycle = this.cycles.get(thread.id) ?? { rounds: 0, paths: [], reviewed: true, fixing: false };
    cycle.reviewed = true;
    cycle.fixing = false;
    this.sendFollowUp(thread, prompt, cycle);
  }

  private threadTurnEnded(session: AcpSession, end: TurnEnd): void {
    const followed = this.takeFollowUp(session);
    if (end.outcome !== "ended") {
      this.cycles.delete(session.id);
      return;
    }
    const root = session.workDir + path.sep;
    const turnPaths = changedPaths(session.thread.items).map((p) => (p.startsWith(root) ? p.slice(root.length) : p));
    const cycle: Cycle = followed ?? { rounds: 0, paths: [], reviewed: false, fixing: false };
    this.cycles.set(session.id, cycle);
    if (!turnPaths.length && !cycle.fixing) return;
    cycle.paths = [...new Set([...cycle.paths, ...turnPaths])];
    this.afterBusy.add(session.id);
    void this.afterTurn(session, cycle, turnPaths).catch((err) => {
      session.thread.notice("error", `The checks did not run: ${err instanceof Error ? err.message : err}`);
    }).finally(() => this.afterBusy.delete(session.id));
  }

  private stillCurrent(session: AcpSession, cycle: Cycle, turns: number): boolean {
    return (
      this.sessions.get(session.id) === session &&
      this.cycles.get(session.id) === cycle &&
      session.thread.userTurns() === turns &&
      !session.thread.activeTurn &&
      session.thread.queue.length === 0
    );
  }

  private async afterTurn(session: AcpSession, cycle: Cycle, turnPaths: string[]): Promise<void> {
    const checks = this.settingsStore.get().checks;
    const turns = session.thread.userTurns();
    const files = turnPaths.filter((p) => !path.isAbsolute(p) && existsSync(path.join(session.workDir, p)));
    if (checks?.format && files.length) {
      const command = formatCommand(checks.format, files);
      const r = await runCommand(command, session.workDir, CHECK_TIMEOUT_MS);
      if (!this.stillCurrent(session, cycle, turns)) return;
      if (r.timedOut) session.thread.notice("error", `Format timed out: ${checks.format}`);
      else if (r.code !== 0) session.thread.notice("error", `Format failed (exit code ${r.code}): ${checks.format}\n${outputTail(r.output, 10, 1500)}`);
    }
    if (checks?.on) {
      const command = checks.command || (await detectCheck(session.workDir));
      if (command) {
        if (!this.stillCurrent(session, cycle, turns)) return;
        session.thread.notice("info", `Running checks: ${command}`);
        const r = await runCommand(command, session.workDir, CHECK_TIMEOUT_MS);
        if (!this.stillCurrent(session, cycle, turns)) return;
        session.checks = r.code === 0 && !r.timedOut ? "passed" : "failed";
        if (r.timedOut) {
          session.thread.notice("error", `Checks timed out after ${Math.round(CHECK_TIMEOUT_MS / 1000)} s: ${command}`);
          return;
        }
        if (r.code === 127) {
          session.thread.notice("error", `The check command was not found: ${command}`);
          return;
        }
        if (r.code !== 0) {
          const max = checks.rounds ?? CHECK_ROUNDS;
          if (cycle.rounds >= max) {
            session.thread.notice("error", `Checks still failing after ${max} ${max === 1 ? "round" : "rounds"}: ${command}`);
            return;
          }
          cycle.rounds++;
          cycle.fixing = true;
          session.thread.notice("error", `Checks failed (exit code ${r.code}): ${command}. Asking ${session.agent} to fix them.`);
          this.sendFollowUp(session, checkFixPrompt(command, r), cycle);
          return;
        }
        session.thread.notice("info", `Checks passed: ${command}`);
      }
    }
    cycle.fixing = false;
    this.startReview(session, cycle);
  }

  private startReview(session: AcpSession, cycle: Cycle): void {
    if (cycle.reviewed || !cycle.paths.length) return;
    const roleId = this.settingsStore.get().team?.review;
    if (!roleId || !this.roles().some((r) => r.id === roleId)) return;
    const busy = [...this.sessions.values()].some(
      (s) => s instanceof AcpSession && s.task?.of === session.id && s.task.kind === "review" && s.status !== "exited"
    );
    if (busy) return;
    cycle.reviewed = true;
    this.delegate(session.id, roleId, reviewTask(cycle.paths, specOf(session.thread.items)), undefined, "review").catch((err) => {
      session.thread.notice("info", `The review did not start: ${err instanceof Error ? err.message : err}`);
    });
  }

  async handoff(id: string, agent: unknown, model?: unknown, cwd?: unknown): Promise<AcpSession> {
    const old = this.acp(id);
    if (typeof agent !== "string" || !agent) throw new Error("No agent given");
    if (old.task && old.task.kind !== "handoff") throw new Error("Switch the agent in the thread this session works for");
    const moved = typeof cwd === "string" && cwd && path.resolve(cwd) !== path.resolve(old.cwd) ? path.resolve(cwd) : undefined;
    if (old.thread.activeTurn) throw new Error(moved ? "Stop the running turn, or wait for it, before moving the thread." : "Stop the running turn, or wait for it, before switching the agent.");
    if (moved && !(existsSync(moved) && statSync(moved).isDirectory())) throw new Error(`${moved} is not a folder.`);
    const meta = old.meta();
    const next = await this.spawnAcp(
      { agent, cwd: moved ?? old.cwd, git: moved ? undefined : old.git, name: meta.title || meta.name, transport: "acp" },
      { task: { of: old.id, kind: "handoff" }, preface: handoffPreface(old.agent, old.thread.items, moved ? old.cwd : undefined), model: typeof model === "string" && model ? model : undefined }
    );
    next.thread.notice("info", moved
      ? `Moved here from ${old.cwd} (${old.id}). ${next.agent} gets the conversation so far with your next message.`
      : `Continued from ${old.agent} (${old.id}). ${next.agent} gets the conversation so far with your next message.`);
    this.adopt(next);
    old.thread.notice("info", moved ? `Moved to ${moved} in ${next.id}.` : `Continued with ${next.agent} in ${next.id}.`);
    old.kill("SIGTERM");
    old.flag(undefined, true);
    return next;
  }

  async fork(id: string, model?: unknown, upTo?: string): Promise<AcpSession> {
    const old = this.acp(id);
    if (old.task && old.task.kind !== "handoff") throw new Error("Fork the thread this session works for");
    let items = old.thread.items;
    if (upTo) {
      const at = items.findIndex((it) => it.id === upTo);
      if (at < 0) throw new Error("That message is no longer in the thread");
      items = items.slice(0, at);
    }
    const meta = old.meta();
    const name = meta.title || meta.name;
    const next = await this.spawnAcp(
      { agent: old.agent, cwd: old.cwd, name: name ? `${name} (fork)` : undefined, transport: "acp" },
      { preface: handoffPreface(old.agent, items), model: typeof model === "string" && model ? model : undefined }
    );
    next.thread.notice("info", upTo ? `Forked from ${old.id} before an earlier message. ${next.agent} gets the conversation up to there with your next message.` : `Forked from ${old.id}. ${next.agent} gets the conversation so far with your next message.`);
    this.adopt(next);
    return next;
  }

  private deliver(sessionId: string, text: string, quiet = false): void {
    const target = this.sessions.get(sessionId);
    if (!target) {
      if (quiet) return;
      throw new Error(`Parent ${sessionId} is gone`);
    }
    try {
      if (target instanceof AcpSession) target.prompt(text.trim());
      else if (target.status === "running" || !quiet) target.write(text);
    } catch (err) {
      if (!quiet) throw err;
    }
  }

  report(fromSessionId: string, text: string): void {
    const from = this.sessions.get(fromSessionId);
    if (!from) throw new Error(`No session ${fromSessionId}`);
    if (!from.parentId) throw new Error(`Session ${fromSessionId} has no parent`);
    this.deliver(from.parentId, frameReport(from, text));
  }

  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  private need(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`No session ${id}`);
    return session;
  }

  pty(id: string): AgentSession {
    const session = this.need(id);
    if (!(session instanceof AgentSession)) throw new Error("Not a terminal session");
    return session;
  }

  acp(id: string): AcpSession {
    const session = this.need(id);
    if (!(session instanceof AcpSession)) throw new Error("Not a structured session");
    return session;
  }

  async prompt(id: string, text: unknown, files?: unknown, images?: unknown, role?: unknown): Promise<PromptResult> {
    const session = this.acp(id);
    if (typeof text !== "string" || !text.trim()) throw new Error("The message is empty");
    const roles = this.roles();
    const mention = roles.length ? mentionedRole(text, roles) : undefined;
    const target =
      mention?.role ??
      (role === "auto" ? pickRole(roles, text) : typeof role === "string" && role && role !== "main" ? roles.find((r) => r.id === role) : undefined);
    if (typeof role === "string" && role && role !== "auto" && role !== "main" && !target) throw new Error(`There is no role "${role}".`);
    if (target && !(session.task && session.task.kind !== "handoff")) {
      const child = await this.delegate(id, target.id, mention?.rest ?? text, files);
      return { queued: false, routed: { role: target.id, sessionId: child.id } };
    }
    const pictures = checkPromptImages(images);
    const checked = await resolvePromptFiles(session.workDir, files);
    if (this.sessions.get(id) !== session) throw new Error(`No session ${id}`);
    return session.prompt(text, checked, pictures);
  }

  settings(): Settings {
    return this.settingsStore.get();
  }

  async setSettings(patch: unknown): Promise<Settings> {
    const next = await this.settingsStore.set(patch);
    pinClaudeAccount(next.claudeAccount);
    this.limitsCache = undefined;
    return next;
  }

  async testPush(): Promise<void> {
    const push = this.settingsStore.get().notify.push;
    if (!push) throw new Error("Add a topic address first.");
    await sendPush(push, { title: "Podyum", text: "Notifications reach this phone." });
  }

  presence(report: PresenceReport): void {
    this.notifier.presence(report);
  }

  rename(id: string, name: unknown): void {
    const session = this.need(id);
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (trimmed.length < 1 || trimmed.length > NAME_MAX) throw new Error(`The name must be 1 to ${NAME_MAX} characters`);
    if (session instanceof AcpSession) session.rename(trimmed);
    else session.name = trimmed;
  }

  readonly panel = new PanelBroker();

  setPanel(id: string, on: unknown): void {
    const s = this.acp(id);
    if (s.task && s.task.kind !== "handoff") throw new Error("Turn this on in the thread itself.");
    s.setPanel(on === true);
  }

  panelCall(sessionId: string, op: unknown, args: unknown): Promise<unknown> {
    const s = this.sessions.get(sessionId);
    if (!(s instanceof AcpSession) || !s.panelOn) return Promise.reject(new Error("This thread may not use the side panel browser. The user turns it on in the Browser panel."));
    return this.panel.call(sessionId, String(op), args);
  }

  mcpOff(id: string, off: unknown): void {
    if (!Array.isArray(off) || off.some((x) => typeof x !== "string") || off.length > 100) throw new Error("off must be a list of server ids");
    this.acp(id).setMcpOff(off as string[]);
  }

  flag(id: string, pinned?: unknown, archived?: unknown, snoozed?: unknown): void {
    this.need(id).flag(
      typeof pinned === "boolean" ? pinned : undefined,
      typeof archived === "boolean" ? archived : undefined,
      snoozed === null ? null : typeof snoozed === "number" && Number.isFinite(snoozed) ? snoozed : undefined
    );
  }

  async remove(id: string): Promise<void> {
    const session = this.need(id);
    this.sessions.delete(id);
    session.kill("SIGTERM");
    for (const s of [...this.sessions.values()]) {
      if (s instanceof AgentSession && s.attachedTo === id) this.discard(s);
    }
    this.notifier.forget(id);
    this.cycles.delete(id);
    this.followUps.delete(id);
    for (const s of [...this.sessions.values()]) {
      if (s instanceof AcpSession && s.task?.of === id && s.task.kind !== "handoff") await this.remove(s.id).catch(() => {});
    }
    if (session instanceof AcpSession) {
      await this.store.remove(id);
      await Promise.race([
        dropCheckpoints(session.workDir, id).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 5000).unref()),
      ]);
    } else {
      session.dispose();
    }
  }

  search(query: unknown): Promise<SearchMatch[]> {
    const threads = [...this.sessions.values()].flatMap((s) =>
      s instanceof AcpSession ? [{ id: s.id, createdAt: s.createdAt, items: s.thread.items }] : []
    );
    return searchThreads(threads, query);
  }

  flush(): Promise<void> {
    const ids = [...this.sessions.values()].filter((s) => s instanceof AcpSession).map((s) => s.id);
    return this.store.flushAll(ids);
  }

  agents(): Promise<AgentInfo[]> {
    return listAgents();
  }

  list(): SessionMeta[] {
    return [...this.sessions.values()].map((s) => s.meta());
  }

  killAll(): void {
    for (const s of this.sessions.values()) s.kill("SIGTERM");
  }

  presetNames(): string[] {
    return Object.keys(PRESETS);
  }

  async buildPlan(id: string, itemId: unknown, model?: unknown): Promise<AcpSession> {
    const old = this.acp(id);
    if (old.task && old.task.kind !== "handoff") throw new Error("Build from the thread this session works for");
    if (typeof itemId !== "string" || !itemId) throw new Error("No message given");
    const { plan, ask } = planAt(old.thread.items, itemId);
    const meta = old.meta();
    const name = meta.title || meta.name;
    const next = await this.spawnAcp(
      { agent: old.agent, cwd: old.cwd, git: old.git, name: name ? `Build: ${name}`.slice(0, NAME_MAX) : "Build from plan", prompt: buildPrompt(plan, ask), transport: "acp" },
      { model: typeof model === "string" && model ? model : undefined }
    );
    next.thread.notice("info", `Building the plan from ${old.id} in a fresh thread.`);
    this.adopt(next);
    old.thread.notice("info", `Building this plan in ${next.id}.`);
    return next;
  }
}
