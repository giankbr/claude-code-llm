/**
 * Open a thread's working folder, or one path inside it, in another app
 * (`GET /api/open/apps`, `POST /api/open`). See CONTRACT.md, "Open in another app".
 *
 * Detection never launches anything: on macOS it looks for app bundles and the
 * CLIs on PATH; on Linux the CLIs and `xdg-open`. The app is always chosen from a
 * fixed table by id, never from the request, and the launcher is spawned detached
 * with an argument array (never a shell string) so the server never waits on it.
 */
import child_process from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitInputError } from "./gitapi.ts";
import { resolveInFolder } from "./wsproc.ts";

export type OpenApp = { id: string; name: string };

/** Injectable for tests: a fake platform, application folders, PATH and launcher. */
export type OpenDeps = {
  platform?: NodeJS.Platform;
  home?: string;
  /** Where macOS app bundles are looked for. */
  appDirs?: string[];
  /** PATH entries to search for the CLIs. */
  pathDirs?: string[];
  /** Runs the launcher; the default spawns it detached. Tests record the argv. */
  spawnDetached?: (cmd: string, args: string[]) => void;
  now?: () => number;
};

type Launch =
  | { via: "cli"; bin: string } //            <bin> <path>
  | { via: "open-a"; appName: string } //     open -a "<App Name>" -- <path>
  | { via: "finder" } //                      open -R -- <path>
  | { via: "xdg"; bin: string }; //           xdg-open <path>

type ResolvedApp = { name: string; launch: Launch };

const EDITORS = [
  { id: "vscode", name: "Visual Studio Code", cli: "code", bundle: "Visual Studio Code.app", bundleName: "Visual Studio Code" },
  { id: "cursor", name: "Cursor", cli: "cursor", bundle: "Cursor.app", bundleName: "Cursor" },
  { id: "zed", name: "Zed", cli: "zed", bundle: "Zed.app", bundleName: "Zed" },
];

/** The order apps are listed in, and the only ids `POST /api/open` accepts. */
const ORDER = ["vscode", "cursor", "zed", "finder"];
const NAME: Record<string, string> = { vscode: "Visual Studio Code", cursor: "Cursor", zed: "Zed", finder: "Finder" };

const DETECT_CACHE_MS = 5_000;
let detectCache: { at: number; map: Map<string, ResolvedApp> } | null = null;

function pathEntries(): string[] {
  return (process.env.PATH ?? "").split(path.delimiter);
}

/** The absolute path of `name` if it is an executable in one of `dirs`, else null. */
async function onPath(name: string, dirs: string[]): Promise<string | null> {
  for (const dir of dirs) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      await fs.promises.access(p, fs.constants.X_OK);
      return p;
    } catch {
      // next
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
      // next
    }
  }
  return false;
}

async function computeDetect(deps: OpenDeps): Promise<Map<string, ResolvedApp>> {
  const platform = deps.platform ?? process.platform;
  const out = new Map<string, ResolvedApp>();
  if (platform === "win32") return out; // no detection yet on Windows
  const pathDirs = deps.pathDirs ?? pathEntries();
  const mac = platform === "darwin";
  const home = deps.home ?? os.homedir();
  const appDirs = deps.appDirs ?? (mac ? ["/Applications", path.join(home, "Applications")] : []);

  for (const e of EDITORS) {
    // Prefer the CLI (`code <path>`); fall back to the bundle on macOS (`open -a`).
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
  // Only the real environment is cached; a test that injects any part of it is detected afresh.
  const cacheable = deps.platform === undefined && deps.home === undefined && deps.appDirs === undefined && deps.pathDirs === undefined;
  const now = deps.now ? deps.now() : Date.now();
  if (cacheable && detectCache && now - detectCache.at < DETECT_CACHE_MS) return detectCache.map;
  const map = await computeDetect(deps);
  if (cacheable) detectCache = { at: now, map };
  return map;
}

/** `GET /api/open/apps`: the apps that are installed, in a fixed order. Never throws. */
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
    // launching is best-effort; the user sees nothing if the app refuses to start
  }
}

/**
 * `POST /api/open`: open `relPath` (or the working folder) in the app with id
 * `appId`. Throws `GitInputError` (400) for an unknown app, an app that is not
 * installed, or a path that leaves the folder.
 */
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
