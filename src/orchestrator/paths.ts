import { existsSync, lstatSync, renameSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The app used to be called maestro. A variable still set under its old name
// (MAESTRO_DIR, MAESTRO_NOTIFY, ...) counts as the new one.
for (const [key, value] of Object.entries(process.env)) {
  if (!key.startsWith("MAESTRO_") || value === undefined) continue;
  const now = "PODYUM_" + key.slice("MAESTRO_".length);
  if (process.env[now] === undefined) process.env[now] = value;
}

/**
 * The default state folder, ~/.podyum. A ~/.maestro from before the rename is
 * moved there once; a link is left at the old place so that worktree paths
 * saved in threads, and a daemon that is still running, keep working.
 */
function defaultStateDir(): string {
  const now = path.join(os.homedir(), ".podyum");
  const old = path.join(os.homedir(), ".maestro");
  if (process.env.NODE_ENV === "test" || existsSync(now)) return now;
  try {
    if (!lstatSync(old).isDirectory()) return now; // a link or a file: nothing to move
    renameSync(old, now);
    try { symlinkSync(now, old); } catch { /* the move is what matters */ }
  } catch { /* no old folder, or another process moved it first */ }
  return existsSync(now) ? now : existsSync(old) ? old : now;
}

/** Machine-global state dir for the orchestrator (agents span many repos). */
export const STATE_DIR = process.env.PODYUM_DIR || defaultStateDir();

export const SOCKET_PATH = path.join(STATE_DIR, "daemon.sock");
export const PID_PATH = path.join(STATE_DIR, "daemon.pid");
export const COUNTER_PATH = path.join(STATE_DIR, "counter.json");
/** One file per structured session plus an index (see core/store.ts). */
export const THREADS_DIR = path.join(STATE_DIR, "threads");
/** The user's settings, MCP servers included (see settings.ts). */
export const SETTINGS_PATH = path.join(STATE_DIR, "settings.json");
/** The scheduled prompts (see core/automations.ts). */
export const AUTOMATIONS_PATH = path.join(STATE_DIR, "automations.json");
export const LOG_PATH = path.join(STATE_DIR, "daemon.log");

/** Absolute path to the daemon entrypoint, resolved relative to this file. */
export function daemonEntry(): string {
  return new URL("./core/daemon.ts", import.meta.url).pathname;
}

/** Repo `bin/` dir — prepended to each session's PATH so agents can call `podyum`. */
export const BIN_DIR = new URL("../../bin/", import.meta.url).pathname;
