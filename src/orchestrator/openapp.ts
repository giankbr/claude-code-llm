import child_process from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitInputError } from "./gitapi.ts";
import { resolveInFolder } from "./wsproc.ts";

export type OpenApp = { id: string; name: string };

export type OpenDeps = {
  platform?: NodeJS.Platform;
  home?: string;
  appDirs?: string[];
  pathDirs?: string[];
  spawnDetached?: (cmd: string, args: string[]) => void;
  now?: () => number;
};

type Launch =
  | { via: "cli"; bin: string }
  | { via: "open-a"; appName: string }
  | { via: "finder" }
  | { via: "xdg"; bin: string };

type ResolvedApp = { name: string; launch: Launch };

const EDITORS = [
  { id: "vscode", name: "Visual Studio Code", cli: "code", bundle: "Visual Studio Code.app", bundleName: "Visual Studio Code" },
  { id: "cursor", name: "Cursor", cli: "cursor", bundle: "Cursor.app", bundleName: "Cursor" },
  { id: "zed", name: "Zed", cli: "zed", bundle: "Zed.app", bundleName: "Zed" },
];

const ORDER = ["vscode", "cursor", "zed", "finder"];
const NAME: Record<string, string> = { vscode: "Visual Studio Code", cursor: "Cursor", zed: "Zed", finder: "Finder" };

const DETECT_CACHE_MS = 5_000;
let detectCache: { at: number; map: Map<string, ResolvedApp> } | null = null;

function pathEntries(): string[] {
  return (process.env.PATH ?? "").split(path.delimiter);
}

async function onPath(name: string, dirs: string[]): Promise<string | null> {
  for (const dir of dirs) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      await fs.promises.access(p, fs.constants.X_OK);
      return p;
    } catch {
    }
  }
  return null;
}

async function anyBundle(dirs: string[], bundle: string): Promise<boolean> {
  for (const dir of dirs) {
    try {
      await fs.promises.stat(path.join(dir, bundle));
      return true;
    } catch {
    }
  }
  return false;
}

async function computeDetect(deps: OpenDeps): Promise<Map<string, ResolvedApp>> {
  const platform = deps.platform ?? process.platform;
  const out = new Map<string, ResolvedApp>();
  if (platform === "win32") return out;
  const pathDirs = deps.pathDirs ?? pathEntries();
  const mac = platform === "darwin";
  const home = deps.home ?? os.homedir();
  const appDirs = deps.appDirs ?? (mac ? ["/Applications", path.join(home, "Applications")] : []);

  for (const e of EDITORS) {
    const cli = await onPath(e.cli, pathDirs);
    if (cli) {
      out.set(e.id, { name: e.name, launch: { via: "cli", bin: cli } });
      continue;
    }
    if (mac && (await anyBundle(appDirs, e.bundle))) {
      out.set(e.id, { name: e.name, launch: { via: "open-a", appName: e.bundleName } });
    }
  }
  if (mac) {
    out.set("finder", { name: "Finder", launch: { via: "finder" } });
  } else {
    const xdg = await onPath("xdg-open", pathDirs);
    if (xdg) out.set("finder", { name: "File manager", launch: { via: "xdg", bin: xdg } });
  }
  return out;
}

async function detect(deps: OpenDeps): Promise<Map<string, ResolvedApp>> {
  const cacheable = deps.platform === undefined && deps.home === undefined && deps.appDirs === undefined && deps.pathDirs === undefined;
  const now = deps.now ? deps.now() : Date.now();
  if (cacheable && detectCache && now - detectCache.at < DETECT_CACHE_MS) return detectCache.map;
  const map = await computeDetect(deps);
  if (cacheable) detectCache = { at: now, map };
  return map;
}

export async function listOpenApps(deps: OpenDeps = {}): Promise<OpenApp[]> {
  let map: Map<string, ResolvedApp>;
  try {
    map = await detect(deps);
  } catch {
    return [];
  }
  return ORDER.filter((id) => map.has(id)).map((id) => ({ id, name: map.get(id)?.name ?? id }));
}

function buildArgv(launch: Launch, target: string): [string, string[]] {
  switch (launch.via) {
    case "cli":
      return [launch.bin, [target]];
    case "open-a":
      return ["open", ["-a", launch.appName, "--", target]];
    case "finder":
      return ["open", ["-R", "--", target]];
    case "xdg":
      return [launch.bin, [target]];
  }
}

function defaultSpawn(cmd: string, args: string[]): void {
  try {
    const child = child_process.spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
  }
}

export async function openInApp(folder: string, appId: unknown, relPath: unknown, deps: OpenDeps = {}): Promise<{ ok: true }> {
  if (typeof appId !== "string" || !ORDER.includes(appId)) throw new GitInputError("That app is not available.");
  const map = await detect(deps);
  const app = map.get(appId);
  if (!app) throw new GitInputError(`${NAME[appId] ?? appId} is not installed.`);
  const where = await resolveInFolder(folder, relPath, { allowRoot: true, what: "Path" });
  const [cmd, args] = buildArgv(app.launch, where.real);
  (deps.spawnDetached ?? defaultSpawn)(cmd, args);
  return { ok: true };
}
