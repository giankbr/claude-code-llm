/**
 * Workspace routes of the web GUI: files, history, pull request, checkpoints
 * (see CONTRACT.md, "Workspace routes").
 *
 * The work is in `fsapi.ts` (tree, file), `gitlog.ts` (log, pull request) and
 * `checkpoints.ts`; this file is the HTTP glue and the module's public face.
 */
import { GitFailure, GitInputError } from "./gitapi.ts";
import { listBranches, switchBranch } from "./branches.ts";
import { listCheckpoints, restoreCheckpoint } from "./checkpoints.ts";
import { listTree, readFileContent, saveFile, SaveConflict } from "./fsapi.ts";
import { gitLog, mergePr, MERGE_METHODS, prDetails, type MergeMethod } from "./gitlog.ts";
import { listOpenApps, openInApp } from "./openapp.ts";
import type { SessionMeta } from "./protocol.ts";
import { readScripts } from "./scripts.ts";
import { WorkspaceNotFound, type WorkspaceDeps } from "./wsproc.ts";

export { listBranches, switchBranch } from "./branches.ts";
export type { Branch, Branches, Worktree } from "./branches.ts";
export { dropCheckpoints, takeCheckpoint } from "./checkpoints.ts";
export type { Checkpoint, RestoreResult } from "./checkpoints.ts";
export { saveFile, SaveConflict } from "./fsapi.ts";
export type { FileContent, SaveResult, TreeEntry } from "./fsapi.ts";
export type { Commit, MergeMethod, NoPr, PrCheck, PrDetails, PrInfo } from "./gitlog.ts";
export { listOpenApps, openInApp } from "./openapp.ts";
export type { OpenApp, OpenDeps } from "./openapp.ts";
export { readScripts } from "./scripts.ts";
export type { ScriptEntry, ScriptList } from "./scripts.ts";
export type { WorkspaceDeps } from "./wsproc.ts";

const ROUTES: Record<string, ("GET" | "POST")[]> = {
  "/api/fs/tree": ["GET"],
  "/api/fs/file": ["GET", "POST"],
  "/api/git/log": ["GET"],
  "/api/git/pr": ["GET"],
  "/api/git/pr/merge": ["POST"],
  "/api/checkpoints": ["GET"],
  "/api/checkpoints/restore": ["POST"],
  "/api/open/apps": ["GET"],
  "/api/open": ["POST"],
  "/api/scripts": ["GET"],
  "/api/git/branches": ["GET"],
  "/api/git/switch": ["POST"],
};

export const MSG_TURN_RUNNING = "Stop the agent before restoring.";
export const MSG_TURN_SWITCH = "Stop the agent before switching branches.";

type RouteResult = { status: number; data: unknown };

/** `handleWorkspaceRoute` with the binaries to run (tests pass fakes). */
export async function handleWorkspaceRouteWith(
  deps: WorkspaceDeps,
  method: string,
  pathname: string,
  query: URLSearchParams,
  body: unknown,
  meta: SessionMeta | undefined
): Promise<RouteResult | null> {
  const methods = Object.prototype.hasOwnProperty.call(ROUTES, pathname) ? ROUTES[pathname] : undefined;
  if (!methods) return null;
  const fail = (status: number, error: string): RouteResult => ({ status, data: { error } });
  if (!methods.includes(method.toUpperCase() as "GET" | "POST")) return fail(405, "Method not allowed.");

  // Listing the installed apps needs no session.
  if (pathname === "/api/open/apps") return { status: 200, data: { apps: await listOpenApps(deps.open ?? {}) } };
  if (!meta) return fail(404, "Thread not found.");

  const folder = meta.git?.worktree ?? meta.cwd;
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  try {
    switch (pathname) {
      case "/api/fs/tree":
        return { status: 200, data: await listTree(folder, query.get("path") ?? undefined, deps) };
      case "/api/fs/file":
        if (method.toUpperCase() === "POST") return { status: 200, data: await saveFile(folder, b) };
        return { status: 200, data: await readFileContent(folder, query.get("path") ?? undefined) };
      case "/api/git/log":
        return { status: 200, data: await gitLog(folder, { limit: query.get("limit") ?? undefined, q: query.get("q") ?? undefined }, deps) };
      case "/api/git/pr":
        return { status: 200, data: await prDetails(folder, deps) };
      case "/api/git/pr/merge": {
        const m = b.method ?? "squash";
        if (typeof m !== "string" || !MERGE_METHODS.includes(m as MergeMethod)) return fail(400, "Unknown merge method.");
        return { status: 200, data: await mergePr(folder, m as MergeMethod, deps) };
      }
      case "/api/checkpoints":
        return { status: 200, data: { checkpoints: await listCheckpoints(folder, meta.id, deps) } };
      case "/api/checkpoints/restore": {
        if (typeof b.checkpointId !== "string" || !b.checkpointId) return fail(400, "A checkpoint id is required.");
        if (meta.activeTurn) return { status: 200, data: { ok: false, message: MSG_TURN_RUNNING, restored: 0, removed: 0 } };
        return { status: 200, data: await restoreCheckpoint(folder, meta.id, b.checkpointId, deps) };
      }
      case "/api/open": {
        if (typeof b.app !== "string" || !b.app) return fail(400, "Choose an app to open in.");
        return { status: 200, data: await openInApp(folder, b.app, b.path, deps.open ?? {}) };
      }
      case "/api/scripts":
        return { status: 200, data: await readScripts(folder) };
      case "/api/git/branches":
        return { status: 200, data: await listBranches(folder, deps) };
      default: {
        // "/api/git/switch"
        if (meta.activeTurn) return { status: 200, data: { ok: false, message: MSG_TURN_SWITCH } };
        if (typeof b.branch !== "string" || !b.branch) return fail(400, "A branch name is required.");
        return { status: 200, data: await switchBranch(folder, b.branch, b.create === true, deps) };
      }
    }
  } catch (e) {
    if (e instanceof SaveConflict) return fail(409, e.message);
    if (e instanceof GitInputError) return fail(400, e.message);
    if (e instanceof WorkspaceNotFound) return fail(404, e.message);
    if (e instanceof GitFailure) return fail(500, e.message);
    return fail(500, "The request failed. Try again.");
  }
}

/**
 * Handle the workspace routes (`/api/fs/*`, `/api/git/log`, `/api/git/pr`,
 * `/api/git/pr/merge`, `/api/checkpoints`, `/api/checkpoints/restore`,
 * `/api/open`, `/api/open/apps`, `/api/scripts`, `/api/git/branches`,
 * `/api/git/switch`). Returns null for any other path so the caller can continue
 * routing; 404 "Thread not found." without `meta` (except `/api/open/apps`, which
 * needs no session); 405 for a wrong method. Never throws.
 */
export async function handleWorkspaceRoute(
  method: string,
  pathname: string,
  query: URLSearchParams,
  body: unknown,
  meta: SessionMeta | undefined
): Promise<{ status: number; data: unknown } | null> {
  return handleWorkspaceRouteWith({}, method, pathname, query, body, meta);
}
