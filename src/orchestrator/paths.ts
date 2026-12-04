import os from "node:os";
import path from "node:path";

export const STATE_DIR = process.env.PODYUM_DIR || path.join(os.homedir(), ".podyum");

export const SOCKET_PATH = path.join(STATE_DIR, "daemon.sock");
export const PID_PATH = path.join(STATE_DIR, "daemon.pid");
export const COUNTER_PATH = path.join(STATE_DIR, "counter.json");
export const THREADS_DIR = path.join(STATE_DIR, "threads");
export const SETTINGS_PATH = path.join(STATE_DIR, "settings.json");
export const AUTOMATIONS_PATH = path.join(STATE_DIR, "automations.json");
export const QUEUE_PATH = path.join(STATE_DIR, "queue.json");
export const LOG_PATH = path.join(STATE_DIR, "daemon.log");

export function daemonEntry(): string {
  return new URL("./core/daemon.ts", import.meta.url).pathname;
}

export const BIN_DIR = new URL("../../bin/", import.meta.url).pathname;
