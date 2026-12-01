import pc from "picocolors";
import {
  ensureDaemon,
  isDaemonRunning,
  OrchestratorClient,
} from "../client.ts";
import { daemonEntry } from "../paths.ts";
import type { SessionMeta } from "../protocol.ts";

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

function statusColor(s: SessionMeta["status"]): string {
  if (s === "running") return pc.green(s);
  if (s === "exited") return pc.dim(s);
  return pc.yellow(s);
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
  const { rest, flags } = parseFlags(head, ["follow", "attach"]);

  const options: Record<string, unknown> = {
    cwd: (flags.cwd as string) || process.cwd(),
    name: flags.name as string | undefined,
  };
  if (raw.length > 0) {
    options.command = raw[0];
    options.args = raw.slice(1);
  } else {
    if (rest.length === 0) die("Usage: sg run <preset> | sg run -- <command> [args]");
    options.agent = rest[0];
    options.args = rest.slice(1);
  }

  await withClient(async (client) => {
    const meta = await client.request<SessionMeta>({ type: "spawn", options: options as never });
    console.log(
      `${pc.cyan(meta.id)} ${pc.bold(meta.agent)} ${statusColor(meta.status)} ${pc.dim(
        `pid ${meta.pid} · ${meta.cwd}`
      )}`
    );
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
    if (sessions.length === 0) {
      console.log(pc.dim("no sessions"));
      return;
    }
    for (const s of sessions) {
      const label = s.name ? pc.italic(` "${s.name}"`) : "";
      const code =
        s.status === "exited" && s.exitCode !== undefined ? pc.dim(`(${s.exitCode})`) : "";
      console.log(
        `${pc.cyan(s.id.padEnd(4))} ${statusColor(s.status).padEnd(18)} ${pc.bold(
          s.agent
        )}${label} ${code} ${pc.dim(s.cwd)}`
      );
    }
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
  if (!id) die("Usage: sg logs <id> [--follow] [--tail N]");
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
  if (!id || !text) die('Usage: sg send <id> <text...> [--raw]');
  await withClient(async (client) => {
    await client.request({ type: "send", sessionId: id, data: text, enter: !flags.raw });
    console.log(pc.dim(`sent to ${id}`));
  });
}

async function cmdKill(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) die("Usage: sg kill <id>");
  await withClient(async (client) => {
    await client.request({ type: "kill", sessionId: id });
    console.log(pc.dim(`killed ${id}`));
  });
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
    die("Usage: sg daemon <start|stop|status> [--foreground]");
  }
}

function help(): void {
  console.log(
    `${pc.bold("sg")} — Sengiku agent orchestrator\n\n` +
      `  sg run <preset> [args]       spawn an agent (claude, codex, opencode, bash)\n` +
      `  sg run -- <cmd> [args]       spawn a raw command\n` +
      `    flags: --name <label> --cwd <dir> --follow\n` +
      `  sg ls                        list sessions\n` +
      `  sg logs <id> [--follow] [--tail N]\n` +
      `  sg send <id> <text> [--raw]  write input to a session\n` +
      `  sg kill <id>                 terminate a session\n` +
      `  sg daemon <start|stop|status>\n`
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
      die(`Unknown command: ${cmd}. Run 'sg help'.`);
  }
}

main().catch((err) => die(err instanceof Error ? err.message : String(err)));
