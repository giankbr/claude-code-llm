import pc from "picocolors";
import {
  ensureDaemon,
  isDaemonRunning,
  OrchestratorClient,
} from "../client.ts";
import { daemonEntry } from "../paths.ts";
import type { SessionMeta } from "../protocol.ts";
import { accent, renderSessionList, spawnedCard } from "../render.ts";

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
  const { rest, flags } = parseFlags(head, ["follow", "attach", "bg", "no-parent"]);

  // Link to the spawning agent's session unless opted out.
  const parentId = flags["no-parent"]
    ? undefined
    : (flags.parent as string | undefined) || process.env.MAESTRO_SESSION;

  const options: Record<string, unknown> = {
    cwd: (flags.cwd as string) || process.cwd(),
    name: flags.name as string | undefined,
    parentId,
  };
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

async function cmdState(args: string[]): Promise<void> {
  const st = (args[0] || "").toLowerCase();
  const valid = ["working", "idle", "done", "blocked"];
  if (!valid.includes(st)) die(`Usage: maestro state <${valid.join("|")}>`);
  // Emit the OSC 7501 status sequence; the daemon reads it from this session's PTY.
  process.stdout.write(`\x1b]7501;state=${st}\x1b\\`);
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
      `      ${pc.dim("--name <label>  --cwd <dir>  --follow")}\n` +
      `  ${cmd("maestro ls")}                        list sessions\n` +
      `  ${cmd("maestro logs")} <id> ${pc.dim("[--follow] [--tail N]")}\n` +
      `  ${cmd("maestro send")} <id> <text> ${pc.dim("[--raw]")}      write input to a session\n` +
      `  ${cmd("maestro report")} <text>              ${pc.dim("(from inside a session) report to parent")}\n` +
      `  ${cmd("maestro state")} <working|idle|done|blocked>  ${pc.dim("(from inside) report status")}\n` +
      `  ${cmd("maestro kill")} <id>                 terminate a session\n` +
      `  ${cmd("maestro daemon")} <start|stop|status>\n` +
      `\n  ${pc.dim("agent-to-agent: inside a session, spawn helpers with")} ${accent(
        "maestro run --name reviewer claude"
      )}\n  ${pc.dim("and have them finish with")} ${accent('maestro report "done: ..."')}\n`
  );
}

async function main(): Promise<void> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "run":
      return cmdRun(rest);
    case "ls":
    case "list":
      return cmdList();
    case "logs":
      return cmdLogs(rest);
    case "send":
      return cmdSend(rest);
    case "report":
      return cmdReport(rest);
    case "state":
      return cmdState(rest);
    case "kill":
      return cmdKill(rest);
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
