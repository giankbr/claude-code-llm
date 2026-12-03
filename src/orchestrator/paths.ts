import { existsSync, lstatSync, renameSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

for (const [key, value] of Object.entries(process.env)) {
  if (!key.startsWith("MAESTRO_") || value === undefined) continue;
  const now = "PODYUM_" + key.slice("MAESTRO_".length);
  if (process.env[now] === undefined) process.env[now] = value;
}

function defaultStateDir(): string {
  const now = path.join(os.homedir(), ".podyum");
  const old = path.join(os.homedir(), ".maestro");
  if (process.env.NODE_ENV === "test" || existsSync(now)) return now;
  try {
    if (!lstatSync(old).isDirectory()) return now;
    renameSync(old, now);
    try { symlinkSync(now, old); } catch {  }
  } catch {  }
  return existsSync(now) ? now : existsSync(old) ? old : now;
}

export const STATE_DIR = process.env.PODYUM_DIR || defaultStateDir();

export const SOCKET_PATH = path.join(STATE_DIR, "daemon.sock");
export const PID_PATH = path.join(STATE_DIR, "daemon.pid");
export const COUNTER_PATH = path.join(STATE_DIR, "counter.json");
export const THREADS_DIR = path.join(STATE_DIR, "threads");
export const SETTINGS_PATH = path.join(STATE_DIR, "settings.json");
export const AUTOMATIONS_PATH = path.join(STATE_DIR, "automations.json");
export const LOG_PATH = path.join(STATE_DIR, "daemon.log");

export function daemonEntry(): string {
  return new URL("./core/daemon.ts", import.meta.url).pathname;
}

export const BIN_DIR = new URL("../../bin/", import.meta.url).pathname;
