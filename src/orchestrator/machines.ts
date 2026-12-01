import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./paths.ts";

const MACHINES_PATH = path.join(STATE_DIR, "machines.json");

export type Machine = {
  /** SSH target: user@host, or an ssh_config Host alias. */
  target: string;
  /** Absolute path to the remote daemon socket (resolved from the remote $HOME). */
  socket: string;
};

export type MachineMap = Record<string, Machine>;

export function loadMachines(): MachineMap {
  try {
    return JSON.parse(readFileSync(MACHINES_PATH, "utf8")) as MachineMap;
  } catch {
    return {};
  }
}

export function saveMachines(map: MachineMap): void {
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(MACHINES_PATH, JSON.stringify(map, null, 2));
}

export function getMachine(name: string): Machine | undefined {
  return loadMachines()[name];
}

export function putMachine(name: string, machine: Machine): void {
  const map = loadMachines();
  map[name] = machine;
  saveMachines(map);
}

export function removeMachine(name: string): boolean {
  const map = loadMachines();
  if (!(name in map)) return false;
  delete map[name];
  saveMachines(map);
  return true;
}
