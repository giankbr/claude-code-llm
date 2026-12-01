import pc from "picocolors";
import {
  ensureDaemon,
  isDaemonRunning,
  OrchestratorClient,
  useSocket,
} from "../client.ts";
import { daemonEntry } from "../paths.ts";
import type { GitInfo, SessionMeta } from "../protocol.ts";
import { accent, renderSessionList, spawnedCard } from "../render.ts";
import {
  commitAll,
  createWorktree,
  diffSummary,
  openPr,
  pushBranch,
  removeWorktree,
  repoRoot,
} from "../git.ts";
import { getMachine, loadMachines, putMachine, removeMachine } from "../machines.ts";
import { ensureRemoteDaemon, openTunnel, remoteHome } from "../ssh.ts";

const argv = process.argv.slice(2);

function die(msg: string): never {
  console.error(pc.red(msg));
  process.exit(1);
}

/** Pull `--key value` and boolean `--flag` out of args; returns rest + flag map. */
function parseFlags(args: string[], booleans: string[] = []): {
  rest: string[];
  flags: Record<string, string | boolean>;
} {
  const flags: Record<string, string | boolean> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (booleans.includes(key)) {
        flags[key] = true;
      } else {
        flags[key] = args[++i] ?? "";
      }
    } else {
      rest.push(a);
    }
  }
  return { rest, flags };
}

async function withClient<T>(fn: (c: OrchestratorClient) => Promise<T>): Promise<T> {
  await ensureDaemon();
  const client = await OrchestratorClient.connect();
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

async function cmdRun(args: string[]): Promise<void> {
  // Everything after `--` is a raw command; otherwise first token is a preset.
  const dashIdx = args.indexOf("--");
  let raw: string[] = [];
  let head = args;
  if (dashIdx !== -1) {
    head = args.slice(0, dashIdx);
    raw = args.slice(dashIdx + 1);
  }
  const { rest, flags } = parseFlags(head, [
    "follow",
    "attach",
    "bg",
    "no-parent",
    "branch",
    "worktree",
  ]);

  // Link to the spawning agent's session unless opted out.
  const parentId = flags["no-parent"]
    ? undefined
    : (flags.parent as string | undefined) || process.env.MAESTRO_SESSION;

  const cwd = (flags.cwd as string) || process.cwd();
  const options: Record<string, unknown> = {
    cwd,
    name: flags.name as string | undefined,
    parentId,
  };

  // T3-style: give this session its own git worktree + branch.
  let git: GitInfo | undefined;
  if (flags.branch || flags.worktree) {
    const repo = repoRoot(cwd);
    if (!repo) die("--branch needs a git repository (run inside one, or pass --cwd)");
    const key = Math.random().toString(36).slice(2, 8);
    git = createWorktree(repo!, key, flags.name as string | undefined);
    options.cwd = git.worktree;
    options.git = git;
  }
  if (raw.length > 0) {
    options.command = raw[0];
    options.args = raw.slice(1);
  } else {
    if (rest.length === 0) die("Usage: maestro run <preset> | maestro run -- <command> [args]");
    options.agent = rest[0];
    options.args = rest.slice(1);
  }

  await withClient(async (client) => {
    const meta = await client.request<SessionMeta>({ type: "spawn", options: options as never });
    console.log(spawnedCard(meta));
    if (flags.follow || flags.attach) await streamLogs(meta.id);
  });
}

async function cmdList(): Promise<void> {
  if (!(await isDaemonRunning())) {
    console.log(pc.dim("daemon not running — no sessions"));
    return;
  }
  await withClient(async (client) => {
    const sessions = await client.request<SessionMeta[]>({ type: "list" });
    console.log(renderSessionList(sessions));
  });
}

async function streamLogs(id: string): Promise<void> {
  const client = await OrchestratorClient.connect();
  const snapshot = await client.follow({ sessionId: id }, (e) => {
    if (e.event === "data") process.stdout.write(e.chunk);
    else if (e.event === "exit") {
      console.log(pc.dim(`\n[${id} exited ${e.exitCode}]`));
      client.close();
      process.exit(0);
    }
  });
  process.stdout.write(snapshot);
  process.on("SIGINT", () => {
    client.close();
    process.exit(0);
  });
}

async function cmdLogs(args: string[]): Promise<void> {
  const { rest, flags } = parseFlags(args, ["follow"]);
  const id = rest[0];
  if (!id) die("Usage: maestro logs <id> [--follow] [--tail N]");
  if (flags.follow) return streamLogs(id);
  await withClient(async (client) => {
    const tail = flags.tail ? Number(flags.tail) : undefined;
    const snapshot = await client.request<string>({ type: "logs", sessionId: id, tail });
    process.stdout.write(snapshot);
    if (!snapshot.endsWith("\n")) process.stdout.write("\n");
  });
}

async function cmdSend(args: string[]): Promise<void> {
  const { rest, flags } = parseFlags(args, ["raw"]);
  const id = rest[0];
  const text = rest.slice(1).join(" ");
  if (!id || !text) die('Usage: maestro send <id> <text...> [--raw]');
  await withClient(async (client) => {
    await client.request({ type: "send", sessionId: id, data: text, enter: !flags.raw });
    console.log(pc.dim(`sent to ${id}`));
  });
}

async function cmdKill(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) die("Usage: maestro kill <id>");
  await withClient(async (client) => {
    await client.request({ type: "kill", sessionId: id });
    console.log(pc.dim(`killed ${id}`));
  });
}

async function cmdReport(args: string[]): Promise<void> {
  const from = process.env.MAESTRO_SESSION;
  if (!from) die("maestro report must run inside an agent session (MAESTRO_SESSION unset)");
  const text = args.join(" ");
  if (!text) die("Usage: maestro report <text...>");
  await withClient(async (client) => {
    await client.request({ type: "report", fromSessionId: from!, text });
    console.log(pc.dim(`reported to parent`));
  });
}

async function sessionMeta(id: string): Promise<SessionMeta> {
  return withClient(async (client) => {
    const list = await client.request<SessionMeta[]>({ type: "list" });
    const m = list.find((s) => s.id === id);
    if (!m) die(`No session ${id}`);
    return m!;
  });
}

function requireGit(m: SessionMeta): GitInfo {
  if (!m.git) die(`${m.id} has no branch — spawn it with 'maestro run --branch'`);
  return m.git!;
}

async function cmdDiff(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) die("Usage: maestro diff <id>");
  const git = requireGit(await sessionMeta(id));
  console.log(accent(git.branch) + pc.dim(` ← ${git.base}`));
  console.log(diffSummary(git));
}

async function cmdCommit(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) die("Usage: maestro commit <id> [-m <message>]");
  // Everything after -m / --message is the commit message (quotes optional).
  const tail = args.slice(1);
  const mi = tail.findIndex((a) => a === "-m" || a === "--message");
  const message = mi !== -1 ? tail.slice(mi + 1).join(" ") || undefined : undefined;
  const git = requireGit(await sessionMeta(id));
  const r = commitAll(git, message);
  if (!r.ok) die(r.err || r.out || "commit failed");
  console.log(accent("committed ") + pc.dim(git.branch) + "\n" + r.out);
}

async function cmdPush(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) die("Usage: maestro push <id>");
  const git = requireGit(await sessionMeta(id));
  const r = pushBranch(git);
  console.log(r.ok ? accent(`pushed ${git.branch}`) : pc.red(r.err || r.out));
  if (!r.ok) process.exit(1);
}

async function cmdPr(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) die("Usage: maestro pr <id>");
  const git = requireGit(await sessionMeta(id));
  const r = openPr(git);
  if (!r.ok) die(r.err || r.out || "gh pr create failed (is `gh` installed and authed?)");
  console.log(accent("PR opened") + "\n" + r.out);
}

async function cmdRm(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) die("Usage: maestro rm <id>");
  const m = await sessionMeta(id);
  await withClient((client) => client.request({ type: "kill", sessionId: id }));
  if (m.git) {
    const r = removeWorktree(m.git);
    console.log(
      r.ok
        ? pc.dim(`killed ${id}, removed worktree (branch ${m.git.branch} kept)`)
        : pc.dim(`killed ${id}; worktree remove: ${r.err || r.out}`)
    );
  } else {
    console.log(pc.dim(`killed ${id}`));
  }
}

async function cmdState(args: string[]): Promise<void> {
  const st = (args[0] || "").toLowerCase();
  const valid = ["working", "idle", "done", "blocked"];
  if (!valid.includes(st)) die(`Usage: maestro state <${valid.join("|")}>`);
  // Emit the OSC 7501 status sequence; the daemon reads it from this session's PTY.
  process.stdout.write(`\x1b]7501;state=${st}\x1b\\`);
}

async function cmdTui(): Promise<void> {
  const { runTui } = await import("../tui.ts");
  await runTui();
}

async function cmdWeb(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const port = flags.port ? Number(flags.port) : 4123;
  const { runWeb } = await import("../web.ts");
  await runWeb(port);
}

/** Full raw passthrough to a session's PTY (like `tmux attach`); detach with Ctrl-]. */
async function cmdAttach(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) die("Usage: maestro attach <id>   (detach: Ctrl-])");
  await ensureDaemon();
  const out = process.stdout;
  const inp = process.stdin;

  const outClient = await OrchestratorClient.connect();
  const ctrlClient = await OrchestratorClient.connect();

  const sendResize = () => {
    if (out.columns && out.rows) {
      ctrlClient.request({ type: "resize", sessionId: id, cols: out.columns, rows: out.rows }).catch(() => {});
    }
  };

  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    try {
      if (inp.isTTY) inp.setRawMode(false);
    } catch {
      // ignore
    }
    inp.pause();
    out.write("\x1b[?1049l"); // leave alt-screen
    outClient.close();
    ctrlClient.close();
    console.log(pc.dim(`\ndetached from ${id}`));
    process.exit(0);
  };

  out.write("\x1b[?1049h\x1b[2J\x1b[H"); // alt-screen + clear
  console.log(pc.dim(`attached to ${id} — Ctrl-] to detach`));

  if (inp.isTTY) inp.setRawMode(true);
  inp.resume();
  inp.on("data", (buf: Buffer) => {
    if (buf.length === 1 && buf[0] === 0x1d) return cleanup(); // Ctrl-]
    ctrlClient.request({ type: "send", sessionId: id, data: buf.toString("utf8"), enter: false }).catch(() => {});
  });
  out.on("resize", sendResize);

  try {
    // Don't replay historical frames (they'd garble a full-screen app); stream
    // live and nudge a resize so the agent repaints its current screen cleanly.
    await outClient.follow({ sessionId: id }, (e) => {
      if (e.sessionId !== id) return;
      if (e.event === "data") out.write(e.chunk);
      else if (e.event === "exit") {
        out.write(`\r\n[exited ${e.exitCode}]\r\n`);
        cleanup();
      }
    });
    sendResize();
    setTimeout(sendResize, 150); // second nudge once the follow is attached
  } catch (err) {
    cleanup();
    die(`attach failed: ${err instanceof Error ? err.message : err}`);
  }
}

async function cmdMachine(args: string[]): Promise<void> {
  const sub = args[0];
  if (sub === "add") {
    const name = args[1];
    const target = args[2];
    if (!name || !target) die("Usage: maestro machine add <name> <ssh-target>  (e.g. machine add vps user@host)");
    let socket: string;
    try {
      socket = `${remoteHome(target!)}/.maestro/daemon.sock`;
    } catch (err) {
      die(`could not reach ${target} over ssh: ${err instanceof Error ? err.message : err}`);
    }
    putMachine(name!, { target: target!, socket: socket! });
    console.log(accent(`added machine ${name}`) + pc.dim(` → ${target} (${socket!})`));
  } else if (sub === "ls" || sub === "list" || sub === undefined) {
    const map = loadMachines();
    const names = Object.keys(map);
    if (names.length === 0) return console.log(pc.dim("no machines — add one: maestro machine add <name> <ssh-target>"));
    for (const n of names) console.log(`${accent(n.padEnd(12))} ${pc.dim(map[n]!.target)}`);
  } else if (sub === "rm" || sub === "remove") {
    const name = args[1];
    if (!name) die("Usage: maestro machine rm <name>");
    console.log(removeMachine(name!) ? pc.dim(`removed ${name}`) : pc.dim(`no such machine ${name}`));
  } else {
    die("Usage: maestro machine <add|ls|rm>");
  }
}

async function cmdDaemon(args: string[]): Promise<void> {
  const sub = args[0];
  if (sub === "start") {
    if (args.includes("--foreground")) {
      await import(daemonEntry());
      return;
    }
    await ensureDaemon();
    console.log(pc.green("daemon running"));
  } else if (sub === "stop") {
    if (!(await isDaemonRunning())) return console.log(pc.dim("daemon not running"));
    const client = await OrchestratorClient.connect();
    await client.request({ type: "shutdown" }).catch(() => {});
    client.close();
    console.log(pc.dim("daemon stopped"));
  } else if (sub === "status") {
    console.log((await isDaemonRunning()) ? pc.green("running") : pc.dim("stopped"));
  } else {
    die("Usage: maestro daemon <start|stop|status> [--foreground]");
  }
}

function help(): void {
  const cmd = (c: string) => accent(c);
  console.log(
    `${accent(pc.bold("maestro"))} ${pc.dim("· the control plane for coding agents")}\n\n` +
      `  ${cmd("maestro run")} <preset> [args]       spawn an agent ${pc.dim("(claude · codex · opencode · bash)")}\n` +
      `  ${cmd("maestro run")} -- <cmd> [args]       spawn a raw command\n` +
      `      ${pc.dim("--name <label>  --cwd <dir>  --follow  --branch")}\n` +
      `  ${cmd("maestro ls")}                        list sessions\n` +
      `  ${cmd("maestro tui")}                       live multi-pane dashboard\n` +
      `  ${cmd("maestro web")} ${pc.dim("[--port N]")}             browser GUI (dark, T3/Troupe-style)\n` +
      `  ${cmd("maestro attach")} <id>               full-screen attach to a session ${pc.dim("(Ctrl-] detach)")}\n` +
      `  ${cmd("maestro logs")} <id> ${pc.dim("[--follow] [--tail N]")}\n` +
      `  ${cmd("maestro send")} <id> <text> ${pc.dim("[--raw]")}      write input to a session\n` +
      `  ${cmd("maestro report")} <text>              ${pc.dim("(from inside a session) report to parent")}\n` +
      `  ${cmd("maestro state")} <working|idle|done|blocked>  ${pc.dim("(from inside) report status")}\n` +
      `  ${cmd("maestro diff")} <id>                 show the session branch's changes\n` +
      `  ${cmd("maestro commit")} <id> ${pc.dim("[-m msg]")}      commit the session's worktree\n` +
      `  ${cmd("maestro push")} <id>                 push the session branch\n` +
      `  ${cmd("maestro pr")} <id>                   open a PR ${pc.dim("(gh)")}\n` +
      `  ${cmd("maestro kill")} <id>                 terminate a session\n` +
      `  ${cmd("maestro rm")} <id>                   kill + remove worktree ${pc.dim("(keeps branch)")}\n` +
      `  ${cmd("maestro machine")} <add|ls|rm>        remote daemons over SSH\n` +
      `  ${cmd("maestro --machine")} <name> <cmd>     run any command against a remote machine\n` +
      `  ${cmd("maestro daemon")} <start|stop|status>\n` +
      `\n  ${pc.dim("agent-to-agent: inside a session, spawn helpers with")} ${accent(
        "maestro run --name reviewer claude"
      )}\n  ${pc.dim("and have them finish with")} ${accent('maestro report "done: ..."')}\n`
  );
}

/** Set up an SSH tunnel to a remote machine's daemon and route the client to it. */
async function connectMachine(name: string): Promise<void> {
  const m = getMachine(name);
  if (!m) die(`unknown machine "${name}" — add it: maestro machine add ${name} <ssh-target>`);
  ensureRemoteDaemon(m!.target);
  const tunnel = await openTunnel(m!.target, m!.socket);
  useSocket(tunnel.localSocket);
  const close = () => tunnel.close();
  process.on("exit", close);
  process.on("SIGINT", () => {
    close();
    process.exit(0);
  });
}

async function main(): Promise<void> {
  const args = [...argv];

  // Global `--machine <name>`: route this command to a remote daemon over SSH.
  const mi = args.indexOf("--machine");
  if (mi !== -1) {
    const name = args[mi + 1];
    args.splice(mi, name ? 2 : 1);
    if (!name) die("Usage: maestro --machine <name> <command>");
    await connectMachine(name!);
  }

  const [cmd, ...rest] = args;
  switch (cmd) {
    case "run":
      return cmdRun(rest);
    case "ls":
    case "list":
      return cmdList();
    case "tui":
    case "ui":
      return cmdTui();
    case "web":
      return cmdWeb(rest);
    case "attach":
    case "a":
      return cmdAttach(rest);
    case "logs":
      return cmdLogs(rest);
    case "send":
      return cmdSend(rest);
    case "report":
      return cmdReport(rest);
    case "state":
      return cmdState(rest);
    case "diff":
      return cmdDiff(rest);
    case "commit":
      return cmdCommit(rest);
    case "push":
      return cmdPush(rest);
    case "pr":
      return cmdPr(rest);
    case "rm":
      return cmdRm(rest);
    case "kill":
      return cmdKill(rest);
    case "machine":
      return cmdMachine(rest);
    case "daemon":
      return cmdDaemon(rest);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return help();
    default:
      die(`Unknown command: ${cmd}. Run 'maestro help'.`);
  }
}

main().catch((err) => die(err instanceof Error ? err.message : String(err)));
