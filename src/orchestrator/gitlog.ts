import { explainFailure, forgetPr, GitFailure, GitInputError } from "./gitapi.ts";
import { hasHead, READ_ENV, run, topLevel, type Run, type WorkspaceDeps } from "./wsproc.ts";

export type Commit = { sha: string; short: string; subject: string; author: string; ts: number; refs: string[] };

export type PrCheck = { name: string; status: "pass" | "fail" | "pending" | "skipped"; url?: string };

export type PrInfo = {
  number: number;
  url: string;
  title: string;
  state: string;
  draft: boolean;
  base: string;
  head: string;
  mergeable?: string;
  checks: PrCheck[];
  feedback: PrFeedback[];
};

export type PrFeedback = { author: string; body: string; ts: number; kind: "comment" | "review"; state?: string };

export type PrDetails = { pr: PrInfo };
export type NoPr = { pr: null; reason?: string };

export type MergeMethod = "merge" | "squash" | "rebase";
export const MERGE_METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

export const LOG_DEFAULT = 60;
export const LOG_MAX = 300;
export const LOG_QUERY_MAX = 200;
const LOG_SCAN_MAX = 5_000;
const GH_VIEW_TIMEOUT_MS = 10_000;
const GH_MERGE_TIMEOUT_MS = 60_000;

const MSG_NOT_REPO = "Not a git repository.";
const MSG_GH_MISSING = "Install the GitHub CLI (gh) to work with pull requests.";
const MSG_GH_SIGNED_OUT = "Not signed in to GitHub. Run `gh auth login` in a terminal.";
const MSG_NO_REMOTE = "This repository has no remote.";
const MSG_NO_PR = "No pull request for this branch.";

const FIELD = "\x1f";
const RECORD = "\x1e";
const LOG_FORMAT = ["%H", "%h", "%s", "%an", "%at", "%D"].join("%x1f") + "%x1e";

export function parseRefs(decoration: string): string[] {
  const out: string[] = [];
  for (const part of decoration.split(", ")) {
    const ref = part.trim();
    if (!ref) continue;
    const arrow = ref.indexOf(" -> ");
    if (arrow === -1) out.push(ref);
    else out.push(ref.slice(0, arrow), ref.slice(arrow + 4));
  }
  return out;
}

export function parseLog(out: string): Commit[] {
  const commits: Commit[] = [];
  for (const raw of out.split(RECORD)) {
    const rec = raw.replace(/^[\r\n]+/, "");
    if (!rec) continue;
    const f = rec.split(FIELD);
    const sha = f[0] ?? "";
    if (f.length < 6 || !/^[0-9a-f]{7,64}$/.test(sha)) continue;
    const seconds = Number(f[4]);
    commits.push({
      sha,
      short: f[1] || sha.slice(0, 7),
      subject: f[2] ?? "",
      author: f[3] ?? "",
      ts: Number.isFinite(seconds) ? seconds * 1000 : 0,
      refs: parseRefs(f[5] ?? ""),
    });
  }
  return commits;
}

export function filterCommits(commits: Commit[], q: string, limit: number): Commit[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return commits.slice(0, limit);
  const out: Commit[] = [];
  for (const c of commits) {
    if (c.subject.toLowerCase().includes(needle) || c.author.toLowerCase().includes(needle) || c.sha.startsWith(needle)) {
      out.push(c);
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function parseLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return LOG_DEFAULT;
  const n = typeof raw === "number" ? raw : /^\d{1,9}$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1) throw new GitInputError(`The limit must be a number from 1 to ${LOG_MAX}.`);
  return Math.min(n, LOG_MAX);
}

export async function gitLog(cwd: string, opts: { limit?: unknown; q?: unknown } = {}, deps: WorkspaceDeps = {}): Promise<{ commits: Commit[] }> {
  const git = deps.git ?? "git";
  const limit = parseLimit(opts.limit);
  if (opts.q !== undefined && opts.q !== null && typeof opts.q !== "string") throw new GitInputError("The search text must be text.");
  const q = (opts.q ?? "").trim();
  if (q.length > LOG_QUERY_MAX) throw new GitInputError("The search text is too long.");

  const root = await topLevel(git, cwd);
  if (!root || !(await hasHead(git, root))) return { commits: [] };
  const r = await run(
    git,
    [
      "-c",
      "log.showSignature=false",
      "log",
      "--no-color",
      "--decorate-refs-exclude=refs/maestro/",
      `--max-count=${q ? LOG_SCAN_MAX : limit}`,
      `--format=${LOG_FORMAT}`,
      "HEAD",
      "--",
    ],
    { cwd: root, env: READ_ENV }
  );
  if (r.code !== 0) throw new GitFailure(explainFailure("Could not read the history", r));
  return { commits: filterCommits(parseLog(r.stdout), q, limit) };
}

const PR_FIELDS = "number,url,title,state,isDraft,baseRefName,headRefName,mergeable,statusCheckRollup,comments,reviews";
const FEEDBACK_MAX = 30;
const FEEDBACK_BODY_MAX = 4000;

function parseFeedback(raw: unknown, kind: PrFeedback["kind"]): PrFeedback | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const body = str(c.body).trim();
  const state = str(c.state).toUpperCase();
  if (!body && !(kind === "review" && (state === "APPROVED" || state === "CHANGES_REQUESTED"))) return null;
  const ts = Date.parse(str(c.submittedAt) || str(c.createdAt));
  const author = c.author && typeof c.author === "object" ? str((c.author as Record<string, unknown>).login) : "";
  const out: PrFeedback = { author: author || "someone", body: body.length > FEEDBACK_BODY_MAX ? body.slice(0, FEEDBACK_BODY_MAX) + " …" : body, ts: Number.isFinite(ts) ? ts : 0, kind };
  if (kind === "review" && state) out.state = state.toLowerCase().replace(/_/g, " ");
  return out;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

function parseCheck(raw: unknown): PrCheck | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  const name = str(c.name) || str(c.context) || str(c.workflowName);
  if (!name) return null;
  const running = str(c.status).toUpperCase();
  const verdict = (str(c.conclusion) || str(c.state)).toUpperCase();
  let status: PrCheck["status"];
  if (running && running !== "COMPLETED") status = "pending";
  else if (verdict === "SUCCESS" || verdict === "NEUTRAL") status = "pass";
  else if (verdict === "SKIPPED") status = "skipped";
  else if (["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(verdict)) status = "fail";
  else status = "pending";
  const check: PrCheck = { name, status };
  const url = str(c.detailsUrl) || str(c.targetUrl);
  if (/^https?:\/\//i.test(url)) check.url = url;
  return check;
}

export function parsePrDetails(out: string): PrInfo | null {
  let j: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(out);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    j = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof j.number !== "number" || !/^https?:\/\//i.test(str(j.url))) return null;
  const pr: PrInfo = {
    number: j.number,
    url: str(j.url),
    title: str(j.title),
    state: str(j.state),
    draft: j.isDraft === true,
    base: str(j.baseRefName),
    head: str(j.headRefName),
    checks: (Array.isArray(j.statusCheckRollup) ? j.statusCheckRollup : []).map(parseCheck).filter((c): c is PrCheck => c !== null),
    feedback: [
      ...(Array.isArray(j.comments) ? j.comments : []).map((c) => parseFeedback(c, "comment")),
      ...(Array.isArray(j.reviews) ? j.reviews : []).map((c) => parseFeedback(c, "review")),
    ].filter((f): f is PrFeedback => f !== null).sort((a, b) => a.ts - b.ts).slice(-FEEDBACK_MAX),
  };
  if (str(j.mergeable)) pr.mergeable = str(j.mergeable);
  return pr;
}

function explainGh(prefix: string, r: Run): string {
  if (r.missing) return MSG_GH_MISSING;
  if (r.timedOut) return `${prefix}: GitHub did not answer in time.`;
  const text = `${r.stderr}\n${r.stdout}`;
  if (/no pull requests? found/i.test(text)) return MSG_NO_PR;
  if (/point to a known GitHub host/i.test(text)) return "This repository is not on GitHub.";
  if (/gh auth login|not logged in|authentication (failed|required)|GH_TOKEN/i.test(text)) return MSG_GH_SIGNED_OUT;
  return explainFailure(prefix, r);
}

async function prContext(git: string, cwd: string): Promise<{ root: string } | { reason: string }> {
  const root = await topLevel(git, cwd);
  if (!root) return { reason: MSG_NOT_REPO };
  const remotes = await run(git, ["remote"], { cwd: root, env: READ_ENV });
  if (remotes.code !== 0 || !remotes.stdout.trim()) return { reason: MSG_NO_REMOTE };
  return { root };
}

export async function prDetails(cwd: string, deps: WorkspaceDeps = {}): Promise<PrDetails | NoPr> {
  const ctx = await prContext(deps.git ?? "git", cwd);
  if ("reason" in ctx) return { pr: null, reason: ctx.reason };
  const r = await run(deps.gh ?? "gh", ["pr", "view", "--json", PR_FIELDS], { cwd: ctx.root, timeoutMs: GH_VIEW_TIMEOUT_MS });
  if (r.code !== 0) return { pr: null, reason: explainGh("Could not read the pull request", r) };
  const pr = parsePrDetails(r.stdout);
  return pr ? { pr } : { pr: null, reason: "Could not read the pull request: gh sent an answer that was not understood." };
}

export async function mergePr(cwd: string, method: MergeMethod = "squash", deps: WorkspaceDeps = {}): Promise<{ ok: boolean; message: string }> {
  if (!MERGE_METHODS.includes(method)) throw new GitInputError("Unknown merge method.");
  const ctx = await prContext(deps.git ?? "git", cwd);
  if ("reason" in ctx) return { ok: false, message: ctx.reason };
  const r = await run(deps.gh ?? "gh", ["pr", "merge", `--${method}`], { cwd: ctx.root, timeoutMs: GH_MERGE_TIMEOUT_MS });
  forgetPr(ctx.root);
  if (r.code !== 0) return { ok: false, message: explainGh("Could not merge the pull request", r) };
  const done = { merge: "merged", squash: "squashed and merged", rebase: "rebased and merged" }[method];
  return { ok: true, message: `Pull request ${done}.` };
}
