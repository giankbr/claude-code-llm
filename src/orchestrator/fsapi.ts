/**
 * The file browser of a thread: one folder level (`GET /api/fs/tree`) and one
 * file (`GET /api/fs/file`). See CONTRACT.md, "Workspace routes".
 *
 * Nothing here follows a path out of the working folder, and no file is read
 * further than what is returned.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { GitInputError } from "./gitapi.ts";
import { mapLimit, READ_ENV, resolveForWrite, resolveInFolder, run, WorkspaceNotFound, type WorkspaceDeps } from "./wsproc.ts";

export type TreeEntry = { name: string; path: string; kind: "dir" | "file"; ignored?: boolean };

export type FileContent =
  | { kind: "text"; path: string; text: string; size: number; truncated: boolean; mtime: number }
  | { kind: "image"; path: string; mime: string; dataUrl: string; size: number }
  | { kind: "binary"; path: string; size: number };

/** The file on disk changed since the content being saved was read. Maps to HTTP 409. */
export class SaveConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SaveConflict";
  }
}

export type SaveResult = { ok: true; mtime: number; size: number };

/** The most text that `POST /api/fs/file` accepts. */
export const SAVE_TEXT_MAX = 2_000_000;

export const TREE_LIMIT = 2_000;
export const TEXT_CAP = 400_000;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const SNIFF_BYTES = 8_192;
/** A UTF-16 unit never takes more than 3 bytes of UTF-8, so this many bytes always fill the cap. */
const TEXT_READ_MAX = TEXT_CAP * 3 + 4;
const CHECK_IGNORE_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------- tree

/** Folders first, then files, each by name ignoring case (exact name as tie-break). */
export function orderEntries<T extends { name: string; kind: "dir" | "file" }>(entries: T[]): T[] {
  const keyed = entries.map((e) => ({ e, key: e.name.toLowerCase() }));
  keyed.sort((a, b) => {
    if (a.e.kind !== b.e.kind) return a.e.kind === "dir" ? -1 : 1;
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    return a.e.name < b.e.name ? -1 : a.e.name > b.e.name ? 1 : 0;
  });
  return keyed.map((k) => k.e);
}

/**
 * Which of `paths` (relative to `cwd`) git ignores. One `git check-ignore`
 * process for the whole list; an empty set outside a repository or when git
 * cannot say.
 */
async function ignoredOf(git: string, cwd: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const r = await run(git, ["check-ignore", "--stdin", "-z"], {
    cwd,
    input: paths.join("\0") + "\0",
    env: READ_ENV,
    timeoutMs: CHECK_IGNORE_TIMEOUT_MS,
  });
  // 0: some are ignored; 1: none; anything else: not a repository or an error.
  if (r.code !== 0) return new Set();
  return new Set(r.stdout.split("\0").filter(Boolean));
}

/** `GET /api/fs/tree`: one level of `relPath` (default: the working folder itself). */
export async function listTree(folder: string, relPath: unknown, deps: WorkspaceDeps = {}): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
  const where = await resolveInFolder(folder, relPath, { allowRoot: true, what: "Folder" });
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(where.real, { withFileTypes: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR") throw new GitInputError("That is a file, not a folder.");
    if (code === "ENOENT") throw new WorkspaceNotFound("Folder not found.");
    throw new GitInputError("The folder cannot be read.");
  }
  const visible = dirents.filter((d) => d.name !== ".git");
  // A link counts as what it points to; a broken one is shown as a file.
  const kinds = await mapLimit(visible, 32, async (d): Promise<"dir" | "file"> => {
    if (d.isDirectory()) return "dir";
    if (!d.isSymbolicLink()) return "file";
    try {
      return (await fs.promises.stat(path.join(where.real, d.name))).isDirectory() ? "dir" : "file";
    } catch {
      return "file";
    }
  });
  const all = orderEntries(visible.map((d, i) => ({ name: d.name, kind: kinds[i] as "dir" | "file" })));
  const truncated = all.length > TREE_LIMIT;
  const shown = truncated ? all.slice(0, TREE_LIMIT) : all;

  // git is asked with the real location, so a folder reached through a link inside the tree still gets marks.
  const realRel = path.relative(where.realRoot, where.real).split(path.sep).join("/");
  const forGit = (name: string) => (realRel ? `${realRel}/${name}` : name);
  const ignored = await ignoredOf(deps.git ?? "git", where.realRoot, shown.map((e) => forGit(e.name)));

  const entries = shown.map((e): TreeEntry => {
    const entry: TreeEntry = { name: e.name, path: where.rel ? `${where.rel}/${e.name}` : e.name, kind: e.kind };
    if (ignored.has(forGit(e.name))) entry.ignored = true;
    return entry;
  });
  return { entries, truncated };
}

// ---------------------------------------------------------------- file

/** The mime type of a png/jpeg/gif/webp by its first bytes, or null. */
export function sniffImage(head: Uint8Array): string | null {
  const at = (i: number) => head[i] ?? -1;
  const ascii = (from: number, s: string) => [...s].every((c, i) => at(from + i) === c.charCodeAt(0));
  if (at(0) === 0x89 && ascii(1, "PNG") && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) return "image/png";
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return null;
}

/**
 * Text or not, by content: a NUL byte or bytes that are not UTF-8 mean binary.
 * `complete` says the chunk is the whole file (else a sequence cut at its end is fine).
 */
export function looksLikeText(chunk: Uint8Array, complete: boolean): boolean {
  if (chunk.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(chunk, { stream: !complete });
    return true;
  } catch {
    return false;
  }
}

async function readUpTo(fh: fs.promises.FileHandle, max: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(max);
  let got = 0;
  while (got < max) {
    const { bytesRead } = await fh.read(buf, got, max - got, got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return buf.subarray(0, got);
}

/** `GET /api/fs/file`: the content of one file, as text, an image, or just its size. */
export async function readFileContent(folder: string, relPath: unknown): Promise<FileContent> {
  const where = await resolveInFolder(folder, relPath);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(where.real);
  } catch {
    throw new WorkspaceNotFound("File not found.");
  }
  if (st.isDirectory()) throw new GitInputError("That is a folder, not a file.");
  // Pipes, sockets and devices are never opened: reading one could block for ever.
  if (!st.isFile()) return { kind: "binary", path: where.rel, size: 0 };
  const size = st.size;

  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(where.real, "r");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new WorkspaceNotFound("File not found.");
    throw new GitInputError("The file cannot be read.");
  }
  try {
    const head = await readUpTo(fh, Math.min(size, SNIFF_BYTES));
    const mime = sniffImage(head);
    if (mime) {
      if (size > IMAGE_MAX_BYTES) return { kind: "binary", path: where.rel, size };
      const all = await readUpTo(fh, IMAGE_MAX_BYTES + 1);
      // Grew past the limit since the stat.
      if (all.length > IMAGE_MAX_BYTES) return { kind: "binary", path: where.rel, size: all.length };
      return { kind: "image", path: where.rel, mime, dataUrl: `data:${mime};base64,${all.toString("base64")}`, size: all.length };
    }
    if (!looksLikeText(head, head.length >= size)) return { kind: "binary", path: where.rel, size };

    const bytes = head.length >= size ? head : await readUpTo(fh, Math.min(size, TEXT_READ_MAX));
    const partial = bytes.length < size;
    // With `stream`, a character cut by the end of the read is left out instead of becoming "�".
    let text = new TextDecoder("utf-8").decode(bytes, { stream: partial });
    let truncated = partial;
    if (text.length > TEXT_CAP) {
      let cut = TEXT_CAP;
      const last = text.charCodeAt(cut - 1);
      if (last >= 0xd800 && last <= 0xdbff) cut--;
      text = text.slice(0, cut);
      truncated = true;
    }
    return { kind: "text", path: where.rel, text, size, truncated, mtime: st.mtimeMs };
  } finally {
    await fh.close().catch(() => {});
  }
}

// ---------------------------------------------------------------- save

/**
 * `POST /api/fs/file`: write `body.text` to a text file, atomically. A temp file
 * in the same folder is written and renamed over the target, keeping an existing
 * file's mode; on any failure the temp file is removed and nothing changes.
 *
 * Refused (as `GitInputError`, 400) for a path outside the folder, through a
 * symlink that leaves it, into `.git`, for a folder, for a file that is not text
 * (payload or existing content), for a file too large to have been read whole,
 * and when the payload is over the cap. A missing file without `create` is 404;
 * a `baseMtime` that no longer matches the file is a `SaveConflict` (409).
 */
export async function saveFile(folder: string, body: Record<string, unknown>): Promise<SaveResult> {
  const text = body.text;
  if (typeof text !== "string") throw new GitInputError("The file content must be text.");
  if (text.length > SAVE_TEXT_MAX) throw new GitInputError("The file is too large to save (at most 2,000,000 characters).");
  const buf = Buffer.from(text, "utf8");
  // A NUL byte makes even a JS string a binary payload; such files are never written here.
  if (!looksLikeText(buf, true)) throw new GitInputError("Only text files can be saved.");

  const baseMtime = typeof body.baseMtime === "number" ? body.baseMtime : undefined;
  const create = body.create === true;

  const where = await resolveForWrite(folder, body.path);
  if (!where.existed) {
    if (!create) throw new WorkspaceNotFound("File not found.");
  } else {
    // An existing target must be an editable text file read whole, and must not have changed.
    const current = await readFileContent(folder, body.path);
    if (current.kind !== "text") throw new GitInputError("Only text files can be saved.");
    if (current.truncated) throw new GitInputError("This file is too large to edit here, so it cannot be saved.");
    if (baseMtime !== undefined && current.mtime !== baseMtime) {
      throw new SaveConflict("The file changed on disk since you opened it.");
    }
  }

  let mode: number | undefined;
  if (where.existed) {
    try {
      mode = (await fs.promises.stat(where.real)).mode & 0o777;
    } catch {
      mode = undefined;
    }
  }

  const dir = path.dirname(where.real);
  const tmp = path.join(dir, `.maestro-save-${process.pid}-${crypto.randomBytes(8).toString("hex")}.tmp`);
  try {
    const fh = await fs.promises.open(tmp, "wx", mode ?? 0o644);
    try {
      await fh.writeFile(buf);
    } finally {
      await fh.close();
    }
    // `open`'s mode is masked by the umask; set the exact mode so an executable file stays executable.
    if (mode !== undefined) await fs.promises.chmod(tmp, mode);
    await fs.promises.rename(tmp, where.real);
  } catch {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw new GitInputError("The file could not be saved.");
  }
  const st = await fs.promises.stat(where.real);
  return { ok: true, mtime: st.mtimeMs, size: st.size };
}
