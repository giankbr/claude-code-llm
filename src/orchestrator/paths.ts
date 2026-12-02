import os from "node:os";
import path from "node:path";

/** Machine-global state dir for the orchestrator (agents span many repos). */
export const STATE_DIR =
  process.env.MAESTRO_DIR || path.join(os.homedir(), ".maestro");

export const SOCKET_PATH = path.join(STATE_DIR, "daemon.sock");
export const PID_PATH = path.join(STATE_DIR, "daemon.pid");
export const COUNTER_PATH = path.join(STATE_DIR, "counter.json");
/** One file per structured session plus an index (see core/store.ts). */
export const THREADS_DIR = path.join(STATE_DIR, "threads");
/** The user's settings, MCP servers included (see settings.ts). */
export const SETTINGS_PATH = path.join(STATE_DIR, "settings.json");
export const LOG_PATH = path.join(STATE_DIR, "daemon.log");

/** Absolute path to the daemon entrypoint, resolved relative to this file. */
export function daemonEntry(): string {
  return new URL("./core/daemon.ts", import.meta.url).pathname;
}

/** Repo `bin/` dir — prepended to each session's PATH so agents can call `maestro`. */
export const BIN_DIR = new URL("../../bin/", import.meta.url).pathname;
