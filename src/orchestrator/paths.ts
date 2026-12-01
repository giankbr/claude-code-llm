import os from "node:os";
import path from "node:path";

/** Machine-global state dir for the orchestrator (agents span many repos). */
export const STATE_DIR =
  process.env.SENGIKU_ORCH_DIR || path.join(os.homedir(), ".sengiku", "orchestrator");

export const SOCKET_PATH = path.join(STATE_DIR, "daemon.sock");
export const PID_PATH = path.join(STATE_DIR, "daemon.pid");
export const COUNTER_PATH = path.join(STATE_DIR, "counter.json");
export const LOG_PATH = path.join(STATE_DIR, "daemon.log");

/** Absolute path to the daemon entrypoint, resolved relative to this file. */
export function daemonEntry(): string {
  return new URL("./core/daemon.ts", import.meta.url).pathname;
}

/** Repo `bin/` dir — prepended to each session's PATH so agents can call `sg`. */
export const BIN_DIR = new URL("../../bin/", import.meta.url).pathname;
