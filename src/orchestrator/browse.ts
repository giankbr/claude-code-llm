/**
 * Folder browser behind the launcher's "choose a folder" (GET `/api/browse`).
 *
 * A web page cannot open the system's folder dialog and get a path back, so
 * the server lists folders and the page lets the user walk them. It lists
 * folders only, never file names or contents.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BROWSE_LIMIT = 500;
const PATH_MAX = 4000;

export type BrowseEntry = { name: string; path: string; repo: boolean };
export type BrowseResult = {
  /** The folder that is listed, absolute and with symlinks resolved. */
  path: string;
  /** Its parent, or null at the top of the disk. */
  parent: string | null;
  home: string;
  /** True when the listed folder is itself a git repository. */
  repo: boolean;
  entries: BrowseEntry[];
  truncated: boolean;
};

/** Bad input or an unreadable folder. `status` is the HTTP status; the message is for the user. */
export class BrowseError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "BrowseError";
    this.status = status;
  }
}

async function isRepo(folder: string): Promise<boolean> {
  try {
    // A worktree or submodule has a `.git` file, a normal clone a `.git` folder.
    await fs.promises.lstat(path.join(folder, ".git"));
    return true;
  } catch {
    return false;
  }
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * The folders inside `where` (default: the home folder). `~` at the start
 * means the home folder. Hidden folders (names starting with a dot) are left
 * out unless `hidden` is set.
 */
export async function listFolders(where: unknown, options: { hidden?: boolean; home?: string } = {}): Promise<BrowseResult> {
  const home = options.home ?? os.homedir();
  if (where !== undefined && where !== null && typeof where !== "string") throw new BrowseError(400, "The folder must be text.");
  let wanted = typeof where === "string" ? where.trim() : "";
  if (wanted.length > PATH_MAX || wanted.includes("\0")) throw new BrowseError(400, "The folder is not valid.");
  if (!wanted) wanted = home;
  wanted = wanted.replace(/^~(?=\/|\\|$)/, home);
  if (!path.isAbsolute(wanted)) throw new BrowseError(400, "Give the full path of the folder, starting with / or ~.");

  let real: string;
  try {
    real = await fs.promises.realpath(path.resolve(wanted));
  } catch {
    throw new BrowseError(404, `Folder not found: ${path.resolve(wanted)}`);
  }
  let names: fs.Dirent[];
  try {
    names = await fs.promises.readdir(real, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR") throw new BrowseError(400, `That is a file, not a folder: ${real}`);
    if (code === "EACCES" || code === "EPERM") throw new BrowseError(403, `maestro is not allowed to read ${real}.`);
    throw new BrowseError(404, `Folder not found: ${real}`);
  }

  const folders: string[] = [];
  for (const entry of names) {
    if (!options.hidden && entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) folders.push(entry.name);
    else if (entry.isSymbolicLink()) {
      // A link counts when it leads to a folder; a broken one is skipped.
      try {
        if ((await fs.promises.stat(path.join(real, entry.name))).isDirectory()) folders.push(entry.name);
      } catch {
        // broken link
      }
    }
  }
  folders.sort(byName);
  const shown = folders.slice(0, BROWSE_LIMIT);
  const entries = await Promise.all(
    shown.map(async (name): Promise<BrowseEntry> => {
      const full = path.join(real, name);
      return { name, path: full, repo: await isRepo(full) };
    })
  );
  const parent = path.dirname(real);
  return {
    path: real,
    parent: parent === real ? null : parent,
    home,
    repo: await isRepo(real),
    entries,
    truncated: folders.length > shown.length,
  };
}
