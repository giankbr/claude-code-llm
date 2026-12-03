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
import { Notifier, senderFromEnv, type Sender } from "../notify.ts";
import type { AgentInfo, PlanUsage, PresenceReport, PromptResult, Role, SearchMatch, SessionMeta, Settings, SpawnOptions, TaskLink } from "../protocol.ts";
import os from "node:os";
import { parseLimits } from "./limits.ts";
import { changedPaths, feedbackPrompt, handoffPreface, lastAgentText, mentionedRole, pickRole, reviewIsClean, reviewTask, rolePreface } from "./roles.ts";
import { firstSeen, prNews, prNewsPrompt } from "./prwatch.ts";
import { prDetails } from "../gitlog.ts";
import { AutomationStore, isDue, type Automation } from "./automations.ts";
import { AUTOMATIONS_PATH, BIN_DIR, COUNTER_PATH, SETTINGS_PATH, SOCKET_PATH, STATE_DIR, THREADS_DIR } from "../paths.ts";
import { SettingsStore } from "../settings.ts";
import { listClaudeConversations, readClaudeConversation, type ClaudeConversation } from "../claudehistory.ts";
import { dropCheckpoints, takeCheckpoint } from "../workspace.ts";

export const NAME_MAX = 120;

/** Frame a child's message the way it lands in the parent's input (hc-style). */
function frameReport(from: Session, text: string): string {
  const label = from.name ? `${from.id} ${from.name}` : from.id;
  return `\n<podyum from="${label}">\n${text}\n</podyum>\n`;
}

/** A session of either transport. */
export type Session = AgentSession | AcpSession;

/** Built-in agent presets. `command` is resolved from PATH at spawn time. */
const PRESETS: Record<string, { command: string; args: string[] }> = {
  claude: { command: "claude", args: [] },
  codex: { command: "codex", args: [] },
  opencode: { command: "opencode", args: [] },
  bash: { command: process.env.SHELL || "bash", args: [] },
};

const CLAUDE_SESSION_FLAGS = new Set(["--session-id", "--resume", "-r", "--continue", "-c"]);

/** The parts of the manager a test replaces. */
export type ManagerOptions = {
  /** Shows a system notification. Default: by environment, see `senderFromEnv`. */
  notify?: Sender;
};

/** `PODYUM_NOTIFY_MIN_TURN_MS`: how long a turn must run to notify when it ends (tests shorten it). */
function minTurnMs(): number | undefined {
  const raw = process.env.PODYUM_NOTIFY_MIN_TURN_MS;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private counter = 0;
  /** Structured sessions on disk. PTY sessions are not kept. */
  private readonly store: ThreadStore;
  private readonly settingsStore: SettingsStore;
  private readonly notifier: Notifier;
  /** Threads whose running turn answers a review: that turn is not reviewed again. */
  private readonly reviewFed = new Set<string>();

  constructor(options: ManagerOptions = {}) {
    if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
    this.settingsStore = new SettingsStore(SETTINGS_PATH);
    this.notifier = new Notifier({
      send: options.notify ?? senderFromEnv(),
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
    // Automations are looked at twice a minute; the timer never keeps the daemon alive.
    setInterval(() => void this.runDueAutomations(), 30_000).unref();
    // Watched pull requests are looked at every two minutes.
    setInterval(() => void this.lookAtPullRequests(), 120_000).unref();
  }

  /** Bring back the sessions of earlier daemon runs as dormant sessions. One bad file never stops the rest. */
  private loadStored(): void {
    for (const stored of this.store.load()) {
      try {
        this.adopt(this.restore(stored));
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[podyum] skipped stored thread ${stored.meta.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
    // The counter file can be lost or older than the threads; an id in use is never handed out again.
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
      git: meta.git,
      task: meta.task,
      preface: meta.preface,
      env: this.sessionEnv(meta.id),
      relaunch: meta.custom ? undefined : () => resolveAcpLaunch(agent),
      mcpServers: this.mcpServers,
      checkpoint: takeCheckpoint,
      restored: {
        thread: Thread.restore(stored.thread),
        createdAt: meta.createdAt,
        lastDataAt: meta.lastDataAt,
        exitCode: meta.exitCode,
        acpSessionId: stored.acpSessionId,
        renamed: meta.renamed,
        pinned: meta.pinned,
        mcpOff: meta.mcpOff,
        prWatch: meta.prWatch,
        archived: meta.archived,
      },
    });
  }

  /** Take a session into the list; a structured one is saved from now on. */
  private adopt(session: Session): void {
    this.sessions.set(session.id, session);
    if (session instanceof AcpSession) {
      const id = session.id;
      session.on("change", () => this.store.schedule(id));
      session.on("turn", () => void this.store.flush(id));
      session.on("exit", () => void this.store.flush(id));
      this.store.schedule(id);
      // Tell the user when the thread needs them, or finished, while they were not looking.
      session.on("needs", (toolTitle: string) => {
        if (this.sessions.get(id) !== session) return;
        this.notifier.event({ kind: "needsYou", sessionId: id, name: this.displayName(session), toolTitle });
      });
      session.on("turn", (end?: TurnEnd) => {
        if (!end || end.outcome === "cancelled" || !end.idle || this.sessions.get(id) !== session) return;
        if (session.task && session.task.kind !== "handoff") return; // a role's answer shows in its thread
        this.notifier.event({ kind: "done", sessionId: id, name: this.displayName(session), turnMs: end.ms });
      });
      session.on("turn", (end?: TurnEnd) => {
        if (!end || !end.idle || this.sessions.get(id) !== session) return;
        // Off the event: what follows starts or stops sessions.
        setImmediate(() => {
          if (this.sessions.get(id) !== session) return;
          if (session.task && session.task.kind !== "handoff") this.taskEnded(session, end);
          else this.threadTurnEnded(session, end);
        });
      });
    }
    // When a child exits, notify its parent (T3 "lineage" awareness). A helper
    // terminal has no one to tell: its exit never becomes a message in a thread.
    if (session.parentId && !(session instanceof AgentSession && session.attachedTo)) {
      session.on("exit", (code: number) => {
        if (this.sessions.get(session.id) !== session) return; // removed
        const label = session.name ? `${session.id} ${session.name}` : session.id;
        this.deliver(session.parentId!, `\n<podyum from="${label}" event="exit" code="${code}"/>\n`, true);
      });
    }
  }

  /** What the user sees as the thread's name. */
  private displayName(session: AcpSession): string {
    const meta = session.meta();
    return meta.title || meta.name || meta.agent;
  }

  /** The user's MCP servers, as they are right now. */
  private readonly mcpServers = () => this.settingsStore.get().mcpServers;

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
      // non-fatal
    }
  }

  /** `t1`, `t2`, ... — ids match the `hc`-style tab naming for familiarity. */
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
    // Give claude a known session id so its transcript can be found and shown
    // as chat. Left alone when the caller picks or resumes a session.
    if (name === "claude" && !args.some((a) => CLAUDE_SESSION_FLAGS.has(a))) {
      args.push("--session-id", randomUUID());
    }
    return { agent: name, command: preset.command, args };
  }

  /** Env of every session: lets the agent inside drive the orchestrator. */
  private sessionEnv(id: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...(extra || {}),
      PODYUM_SESSION: id,
      MAESTRO_SESSION: id, // the name before the rename
      PODYUM_SOCKET: SOCKET_PATH,
      PATH: `${BIN_DIR}:${process.env.PATH || ""}`,
    };
  }

  async spawn(options: SpawnOptions): Promise<Session> {
    if (options.attachedTo) return this.spawnAttached(options);
    const session = options.transport === "acp" ? await this.spawnAcp(options) : this.spawnPty(options);
    this.adopt(session);
    return session;
  }

  /** The thread `id` a helper terminal can belong to, or an error naming why not. */
  private threadFor(id: string): Session {
    const thread = this.need(id);
    if (thread instanceof AgentSession && thread.attachedTo) throw new Error("That is a terminal, not a thread");
    return thread;
  }

  /** A helper terminal of a thread: a PTY session in the thread's working folder, with no parent to report to. */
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

  /** The helper terminal of a thread: the running one when there is one, else a new shell. */
  terminal(threadId: string): AgentSession {
    this.threadFor(threadId);
    let running: AgentSession | undefined;
    for (const s of [...this.sessions.values()]) {
      if (!(s instanceof AgentSession) || s.attachedTo !== threadId) continue;
      if (s.status !== "exited") running ??= s;
      else this.discard(s); // an ended one is replaced, not piled up
    }
    return running ?? this.spawnAttached({ agent: "bash", attachedTo: threadId, name: "Terminal" });
  }

  /** A brand-new helper terminal for a thread, even when one is already running
   * (the page may show several side by side). Ended ones are swept first. */
  newTerminal(threadId: string): AgentSession {
    this.threadFor(threadId);
    for (const s of [...this.sessions.values()]) {
      if (s instanceof AgentSession && s.attachedTo === threadId && s.status === "exited") this.discard(s);
    }
    return this.spawnAttached({ agent: "bash", attachedTo: threadId, name: "Terminal" });
  }

  /** Forget a PTY session and end it if it still runs. */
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
    // A terminal has no "ready" signal: type the first message once the program
    // has printed something (or after a short wait), not into a blank screen.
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

  /** Structured session: the catalog's ACP launch command, or a raw ACP server command. */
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
      git: options.git,
      prompt: options.prompt,
      task: extra.task,
      preface: extra.preface,
      model: extra.model,
      env: this.sessionEnv(id, options.env),
      mcpServers: this.mcpServers,
      checkpoint: takeCheckpoint,
    });
  }

  // ---- watched pull requests -----------------------------------------------------

  private prLooking = false;

  /** Start or stop watching a thread's pull request. Starting needs one to exist. */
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
        if (!r?.pr || !s.prWatch) continue; // gh failed, or the watch stopped meanwhile: try again next time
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

  // ---- automations ------------------------------------------------------------------

  private readonly automationStore = new AutomationStore(AUTOMATIONS_PATH);
  private readonly automationsRunning = new Set<string>();

  automations(): Automation[] { return this.automationStore.all(); }
  saveAutomation(input: unknown): Automation { return this.automationStore.save(input); }
  removeAutomation(id: unknown): void { if (typeof id === "string") this.automationStore.remove(id); }

  /** Start an automation's thread now. When its last thread is still in a turn, nothing starts: runs never pile up. */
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
      if (last instanceof AcpSession && last.thread.activeTurn) continue; // tried again at the next look
      await this.runAutomation(a.id).catch(() => {}); // the reason is kept with the automation
    }
  }

  // ---- conversations of the Claude CLI ---------------------------------------------

  /** The thread that holds the agent session `acpSessionId`, if any. */
  private threadHolding(acpSessionId: string): AcpSession | undefined {
    for (const s of this.sessions.values()) {
      if (s instanceof AcpSession && s.record().acpSessionId === acpSessionId) return s;
    }
    return undefined;
  }

  /** Recent conversations of the Claude CLI on this machine, each with the thread that already holds it. */
  async claudeHistory(): Promise<ClaudeConversation[]> {
    const list = await listClaudeConversations();
    for (const c of list) {
      const thread = this.threadHolding(c.sessionId);
      if (thread) c.threadId = thread.id;
    }
    return list;
  }

  /**
   * Bring a Claude CLI conversation in as a sleeping thread. It shows what was
   * said; the first message sent wakes the agent, which opens its own session
   * of that id and so has the whole conversation.
   */
  async importClaude(sessionId: unknown): Promise<AcpSession> {
    if (typeof sessionId !== "string" || !sessionId) throw new Error("No conversation given");
    const have = this.threadHolding(sessionId);
    if (have) return have;
    const log = await readClaudeConversation(sessionId);
    if (!log || !log.items.length) throw new Error("That conversation was not found in the Claude CLI logs.");
    if (!log.cwd || !existsSync(log.cwd)) throw new Error(`The folder of that conversation is gone: ${log.cwd || "unknown"}.`);
    const launch = await resolveAcpLaunch("claude");
    const again = this.threadHolding(sessionId); // asked twice at once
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

  // ---- plan limits ---------------------------------------------------------------

  private limitsCache?: { at: number; value: PlanUsage[] };
  private limitsRun?: Promise<PlanUsage[]>;

  /** The plan limits of every Claude account in the catalog. Each is asked with `/usage`, which costs no tokens. */
  limits(refresh = false): Promise<PlanUsage[]> {
    if (!refresh && this.limitsCache && Date.now() - this.limitsCache.at < 180_000) return Promise.resolve(this.limitsCache.value);
    this.limitsRun ??= (async () => {
      const agents = (await listAgents()).filter((a) => a.transport === "acp" && (a.id === "claude" || a.login !== undefined) && !a.hidden);
      const value = await Promise.all(agents.map((a) => this.limitsOf(a)));
      this.limitsCache = { at: Date.now(), value };
      return value;
    })().finally(() => { this.limitsRun = undefined; });
    return this.limitsRun;
  }

  /** Ask one account: a short-lived session that is never listed or saved. */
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

  // ---- roles: several agents working on one thread --------------------------------

  private roles(): Role[] {
    return this.settingsStore.get().roles ?? [];
  }

  /** The thread a session works for; a thread is its own. */
  private threadOf(session: AcpSession): AcpSession {
    if (!session.task || session.task.kind === "handoff") return session;
    const owner = this.sessions.get(session.task.of);
    return owner instanceof AcpSession ? owner : session;
  }

  /**
   * Give `text` to a role: a new session of the role's agent in the thread's
   * folder, told the role's instructions and the thread's recent conversation.
   * It is listed with `task.of` naming the thread, and stops after its answer.
   */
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

  /** A role finished a turn: hand a review to the thread's agent, and stop the role's process after its first answer. */
  private taskEnded(session: AcpSession, end: TurnEnd): void {
    const task = session.task!;
    const first = session.thread.userTurns() <= 1;
    if (first) session.kill("SIGTERM"); // it can be woken by a message; an idle process per task would pile up
    if (task.kind !== "review" || !first || end.outcome !== "ended") return;
    if (this.settingsStore.get().team?.sendBack === false) return;
    const thread = this.sessions.get(task.of);
    const answer = lastAgentText(session.thread.items);
    if (!(thread instanceof AcpSession) || reviewIsClean(answer)) return;
    const role = this.roles().find((r) => r.id === task.role);
    try {
      this.reviewFed.add(thread.id);
      thread.prompt(feedbackPrompt(role?.name ?? "the reviewer", session.agent, answer));
    } catch {
      this.reviewFed.delete(thread.id); // the thread cannot take it; the review stays readable in the thread
    }
  }

  /** A thread's agent finished a turn: when it changed files and a review role is set, start the review. */
  private threadTurnEnded(session: AcpSession, end: TurnEnd): void {
    // One round: the turn that answers a review is not reviewed again.
    if (this.reviewFed.delete(session.id) || end.outcome !== "ended") return;
    const roleId = this.settingsStore.get().team?.review;
    if (!roleId || !this.roles().some((r) => r.id === roleId)) return;
    const root = session.workDir + path.sep;
    const paths = changedPaths(session.thread.items).map((p) => (p.startsWith(root) ? p.slice(root.length) : p));
    if (!paths.length) return;
    const busy = [...this.sessions.values()].some(
      (s) => s instanceof AcpSession && s.task?.of === session.id && s.task.kind === "review" && s.status !== "exited"
    );
    if (busy) return;
    this.delegate(session.id, roleId, reviewTask(paths), undefined, "review").catch((err) => {
      session.thread.notice("info", `The review did not start: ${err instanceof Error ? err.message : err}`);
    });
  }

  /**
   * Continue a thread with another agent: a new thread in the same folder that
   * gets the conversation with the user's next message. The old thread is
   * stopped and archived. With `cwd` the new thread works in that folder
   * instead, which is how a thread is moved to another folder.
   */
  async handoff(id: string, agent: unknown, model?: unknown, cwd?: unknown): Promise<AcpSession> {
    const old = this.acp(id);
    if (typeof agent !== "string" || !agent) throw new Error("No agent given");
    if (old.task && old.task.kind !== "handoff") throw new Error("Switch the agent in the thread this session works for");
    const moved = typeof cwd === "string" && cwd && path.resolve(cwd) !== path.resolve(old.cwd) ? path.resolve(cwd) : undefined;
    if (old.thread.activeTurn) throw new Error(moved ? "Stop the running turn, or wait for it, before moving the thread." : "Stop the running turn, or wait for it, before switching the agent.");
    if (moved && !(existsSync(moved) && statSync(moved).isDirectory())) throw new Error(`${moved} is not a folder.`);
    const meta = old.meta();
    const next = await this.spawnAcp(
      // A worktree belongs to the folder it was made for: a moved thread works in the new folder as it is.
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

  /**
   * A second thread that starts from this one's conversation: same agent and
   * folder, and it gets the conversation with the user's next message. The
   * first thread goes on as it was, so two directions can be tried.
   */
  async fork(id: string, model?: unknown): Promise<AcpSession> {
    const old = this.acp(id);
    if (old.task && old.task.kind !== "handoff") throw new Error("Fork the thread this session works for");
    const meta = old.meta();
    const name = meta.title || meta.name;
    const next = await this.spawnAcp(
      // No worktree of its own: it works in the same folder, and removing it must not remove the first thread's worktree.
      { agent: old.agent, cwd: old.cwd, name: name ? `${name} (fork)` : undefined, transport: "acp" },
      { preface: handoffPreface(old.agent, old.thread.items), model: typeof model === "string" && model ? model : undefined }
    );
    next.thread.notice("info", `Forked from ${old.id}. ${next.agent} gets the conversation so far with your next message.`);
    this.adopt(next);
    return next;
  }

  /** Put text into a session's input: PTY stdin, or a new turn for a structured session. */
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

  /** Deliver a child's report into its parent session's input. */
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

  /** The PTY session `id`, or an error naming why not. */
  pty(id: string): AgentSession {
    const session = this.need(id);
    if (!(session instanceof AgentSession)) throw new Error("Not a terminal session");
    return session;
  }

  /** The structured (ACP) session `id`, or an error naming why not. */
  acp(id: string): AcpSession {
    const session = this.need(id);
    if (!(session instanceof AcpSession)) throw new Error("Not a structured session");
    return session;
  }

  /** Send a message to a structured session; `files` are checked against its working folder first. */
  async prompt(id: string, text: unknown, files?: unknown, images?: unknown, role?: unknown): Promise<PromptResult> {
    const session = this.acp(id);
    if (typeof text !== "string" || !text.trim()) throw new Error("The message is empty");
    // A role takes the message instead: named by the caller, by "@role" at its start, or picked from the roles' words.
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

  /** Merge a partial `Settings`, validate and save; the new settings apply to sessions started or woken from now on. */
  async setSettings(patch: unknown): Promise<Settings> {
    const next = await this.settingsStore.set(patch);
    pinClaudeAccount(next.claudeAccount);
    this.limitsCache = undefined;
    return next;
  }

  /** A page reports whether it is in front and which thread it shows. */
  presence(report: PresenceReport): void {
    this.notifier.presence(report);
  }

  /** Set a session's name (1–120 chars after trimming). */
  rename(id: string, name: unknown): void {
    const session = this.need(id);
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (trimmed.length < 1 || trimmed.length > NAME_MAX) throw new Error(`The name must be 1 to ${NAME_MAX} characters`);
    if (session instanceof AcpSession) session.rename(trimmed);
    else session.name = trimmed;
  }

  /** Choose which of the user's MCP servers a thread goes without. */
  mcpOff(id: string, off: unknown): void {
    if (!Array.isArray(off) || off.some((x) => typeof x !== "string") || off.length > 100) throw new Error("off must be a list of server ids");
    this.acp(id).setMcpOff(off as string[]);
  }

  /** Set a thread's pin/archive flags (ACP: stored; PTY: for the life of the session). */
  flag(id: string, pinned?: unknown, archived?: unknown): void {
    this.need(id).flag(
      typeof pinned === "boolean" ? pinned : undefined,
      typeof archived === "boolean" ? archived : undefined
    );
  }

  /** End the session if it runs and forget it, including its file. */
  async remove(id: string): Promise<void> {
    const session = this.need(id);
    this.sessions.delete(id);
    session.kill("SIGTERM");
    // Its helper terminals go with it.
    for (const s of [...this.sessions.values()]) {
      if (s instanceof AgentSession && s.attachedTo === id) this.discard(s);
    }
    this.notifier.forget(id);
    this.reviewFed.delete(id);
    // What roles did for it goes with it.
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

  /** Case-insensitive search over the user and agent messages of every structured thread. */
  search(query: unknown): Promise<SearchMatch[]> {
    const threads = [...this.sessions.values()].flatMap((s) =>
      s instanceof AcpSession ? [{ id: s.id, createdAt: s.createdAt, items: s.thread.items }] : []
    );
    return searchThreads(threads, query);
  }

  /** Write everything that is not on disk yet (shutdown). */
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
}
