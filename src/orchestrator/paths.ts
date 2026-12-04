import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export const STATE_DIR = process.env.PODYUM_DIR || path.join(os.homedir(), ".podyum");

export function socketPath(dir: string): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\podyum-${createHash("sha256").update(path.resolve(dir).toLowerCase()).digest("hex").slice(0, 16)}`
    : path.join(dir, "daemon.sock");
}
export const SOCKET_PATH = socketPath(STATE_DIR);
export const SHELL = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : process.env.SHELL || "bash";
export const PID_PATH = path.join(STATE_DIR, "daemon.pid");
export const COUNTER_PATH = path.join(STATE_DIR, "counter.json");
export const THREADS_DIR = path.join(STATE_DIR, "threads");
export const SETTINGS_PATH = path.join(STATE_DIR, "settings.json");
export const AUTOMATIONS_PATH = path.join(STATE_DIR, "automations.json");
export const QUEUE_PATH = path.join(STATE_DIR, "queue.json");
export const LOG_PATH = path.join(STATE_DIR, "daemon.log");

export function daemonEntry(): string {
  return fileURLToPath(new URL("./core/daemon.ts", import.meta.url));
}

export const BIN_DIR = fileURLToPath(new URL("../../bin/", import.meta.url));
