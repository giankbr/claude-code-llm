/**
 * Workspace routes of the web GUI: files, history, pull request, checkpoints
 * (see CONTRACT.md, "Workspace routes").
 *
 * The work is in `fsapi.ts` (tree, file), `gitlog.ts` (log, pull request) and
 * `checkpoints.ts`; this file is the HTTP glue and the module's public face.
 */
import { GitFailure, GitInputError } from "./gitapi.ts";
import { listCheckpoints, restoreCheckpoint } from "./checkpoints.ts";
import { listTree, readFileContent } from "./fsapi.ts";
import { gitLog, mergePr, MERGE_METHODS, prDetails, type MergeMethod } from "./gitlog.ts";
import type { SessionMeta } from "./protocol.ts";
import { WorkspaceNotFound, type WorkspaceDeps } from "./wsproc.ts";

export { dropCheckpoints, takeCheckpoint } from "./checkpoints.ts";
export type { Checkpoint, RestoreResult } from "./checkpoints.ts";
export type { FileContent, TreeEntry } from "./fsapi.ts";
export type { Commit, MergeMethod, NoPr, PrCheck, PrDetails, PrInfo } from "./gitlog.ts";
export type { WorkspaceDeps } from "./wsproc.ts";

const ROUTES: Record<string, "GET" | "POST"> = {
  "/api/fs/tree": "GET",
  "/api/fs/file": "GET",
  "/api/git/log": "GET",
  "/api/git/pr": "GET",
  "/api/git/pr/merge": "POST",
  "/api/checkpoints": "GET",
  "/api/checkpoints/restore": "POST",
};

export const MSG_TURN_RUNNING = "Stop the agent before restoring.";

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
  const expected = Object.prototype.hasOwnProperty.call(ROUTES, pathname) ? ROUTES[pathname] : undefined;
  if (!expected) return null;
  const fail = (status: number, error: string): RouteResult => ({ status, data: { error } });
  if (method.toUpperCase() !== expected) return fail(405, "Method not allowed.");
  if (!meta) return fail(404, "Thread not found.");

  const folder = meta.git?.worktree ?? meta.cwd;
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  try {
    switch (pathname) {
      case "/api/fs/tree":
        return { status: 200, data: await listTree(folder, query.get("path") ?? undefined, deps) };
      case "/api/fs/file":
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
      default: {
        // "/api/checkpoints/restore"
        if (typeof b.checkpointId !== "string" || !b.checkpointId) return fail(400, "A checkpoint id is required.");
        if (meta.activeTurn) return { status: 200, data: { ok: false, message: MSG_TURN_RUNNING, restored: 0, removed: 0 } };
        return { status: 200, data: await restoreCheckpoint(folder, meta.id, b.checkpointId, deps) };
      }
    }
  } catch (e) {
    if (e instanceof GitInputError) return fail(400, e.message);
    if (e instanceof WorkspaceNotFound) return fail(404, e.message);
    if (e instanceof GitFailure) return fail(500, e.message);
    return fail(500, "The request failed. Try again.");
  }
}

/**
 * Handle the workspace routes (`/api/fs/*`, `/api/git/log`, `/api/git/pr`,
 * `/api/git/pr/merge`, `/api/checkpoints`, `/api/checkpoints/restore`).
 * Returns null for any other path so the caller can continue routing; 404
 * "Thread not found." without `meta`; 405 for a wrong method. Never throws.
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
