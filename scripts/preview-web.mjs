#!/usr/bin/env node
// Preview server for the maestro web GUI. No dependencies, no daemon.
// Serves src/orchestrator/web/app.html at / and implements every HTTP route of
// src/orchestrator/CONTRACT.md with in-memory fake data that behaves: prompts
// stream, tools change status, a permission blocks the turn, cancel stops it.
//
//   node scripts/preview-web.mjs [--port 4124]
//
// Triggers, for reviewing states by hand:
//   prompt containing "refuse"   → the turn ends with an error notice
//   prompt containing "crash"    → the session fails (meta.error, state.error)
//   prompt containing "long"     → a long streamed answer (scroll behaviour)
//   commit message with "fail"   → the push step fails
//   folder containing "missing"  → spawn fails with "Folder not found"
//   "New worktree" outside a repo (folder containing "notes") → spawn fails
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";

const PAGE = fileURLToPath(new URL("../src/orchestrator/web/app.html", import.meta.url));
const argPort = process.argv.indexOf("--port");
const PORT = argPort > -1 ? Number(process.argv[argPort + 1]) : 4124;
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("--port needs a number between 1 and 65535");
  process.exit(1);
}

const HOME = os.homedir();
const now = () => Date.now();
let seq = 0;
const uid = (p) => `${p}_${(++seq).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/* ---------- catalog ---------- */
const AGENTS = [
  { id: "claude", name: "Claude Code", transport: "acp", available: true },
  { id: "codex", name: "Codex", transport: "acp", available: true },
  { id: "opencode", name: "opencode", transport: "acp", available: false, reason: "opencode is not installed" },
  { id: "gemini", name: "Gemini CLI", transport: "acp", available: true },
  { id: "bash", name: "Shell", transport: "pty", available: true },
];

const MODELS = {
  claude: [
    { value: "opus", name: "Opus 4.5", description: "Most capable, slower" },
    { value: "sonnet", name: "Sonnet 4.5", description: "Balanced" },
    { value: "haiku", name: "Haiku 4.5", description: "Fastest" },
  ],
  codex: [
    { value: "gpt-5-codex", name: "GPT-5 Codex" },
    { value: "gpt-5-mini", name: "GPT-5 mini", description: "Cheaper, faster" },
  ],
  gemini: [
    { value: "gemini-3-pro", name: "Gemini 3 Pro" },
    { value: "gemini-3-flash", name: "Gemini 3 Flash" },
  ],
};
function configFor(agent) {
  const models = MODELS[agent] || MODELS.claude;
  return [
    // deliberately not in display order: the GUI sorts model, mode, rest
    {
      id: "thought_level", name: "Thinking", category: "thought_level", currentValue: "medium",
      options: [
        { value: "off", name: "Off" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High", description: "Thinks longer before acting" },
      ],
    },
    {
      id: "mode", name: "Mode", category: "mode", currentValue: "default",
      options: [
        { value: "default", name: "Ask before edits", description: "Asks before changing files" },
        { value: "acceptEdits", name: "Accept edits", description: "Edits files without asking" },
        { value: "plan", name: "Plan", description: "Reads and plans, changes nothing" },
      ],
    },
    { id: "model", name: "Model", category: "model", currentValue: models[0].value, options: models },
  ];
}

/* ---------- sessions ---------- */
/** id → { meta, thread?, git, screen?, chat?, turn? } */
const S = new Map();

function newThread(agent) {
  return { rev: 0, items: [], state: { activeTurn: false, configOptions: configFor(agent), usage: { used: 0, size: 200000 } } };
}
function push(sess, item) {
  const t = sess.thread;
  const full = { id: item.id || uid(item.kind), rev: ++t.rev, ts: now(), ...item };
  t.items.push(full);
  return full;
}
function touch(sess, item, patch) {
  Object.assign(item, patch);
  item.rev = ++sess.thread.rev;
  return item;
}
function unanswered(sess) {
  return sess.thread ? sess.thread.items.filter((i) => i.kind === "permission" && !i.resolved) : [];
}
/** Derived fields, as the contract says the daemon derives them. */
function metaOf(sess) {
  const m = sess.meta;
  if (m.transport === "acp") {
    m.activeTurn = sess.thread.state.activeTurn;
    if (m.status !== "exited") {
      m.agentState = unanswered(sess).length ? "blocked" : m.activeTurn ? "working" : "idle";
    }
  }
  return m;
}

function makeSession({ agent, cwd, name, title, git, ago = 0, transport }) {
  const info = AGENTS.find((a) => a.id === agent);
  const tr = transport || (info ? info.transport : "pty");
  const id = uid("s").replace("_", "");
  const meta = {
    id, agent, transport: tr,
    command: tr === "acp" ? "claude-agent-acp" : agent === "bash" ? "/bin/zsh" : agent,
    args: [], cwd, name, status: "running", agentState: "idle",
    pid: 40000 + Math.floor(Math.random() * 9000),
    createdAt: now() - ago, lastDataAt: now() - ago,
  };
  if (title) meta.title = title;
  if (git) meta.git = git;
  const sess = { meta, git: null, turn: null };
  if (tr === "acp") sess.thread = newThread(agent);
  else sess.screen = `\x1b[32m${os.userInfo().username}\x1b[0m \x1b[34m${cwd.replace(HOME, "~")}\x1b[0m % `;
  S.set(id, sess);
  return sess;
}

/* ---------- git fakes ---------- */
const OLD_RENDER = `export function renderRow(row: Row): string {
  const cells = row.cells.map((c) => c.text);
  return cells.join(" ");
}

export function renderTable(rows: Row[]): string {
  return rows.map(renderRow).join("\\n");
}
`;
const NEW_RENDER = `export function renderRow(row: Row, widths: number[]): string {
  const cells = row.cells.map((c, i) => c.text.padEnd(widths[i] ?? 0));
  return cells.join("  ").trimEnd();
}

function columnWidths(rows: Row[]): number[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.cells.forEach((c, i) => {
      widths[i] = Math.max(widths[i] ?? 0, c.text.length);
    });
  }
  return widths;
}

export function renderTable(rows: Row[]): string {
  const widths = columnWidths(rows);
  return rows.map((r) => renderRow(r, widths)).join("\\n");
}
`;
/** Line diff (LCS) → [sign, line][]; inputs here are small. */
function diffLines(o, n) {
  const L = Array.from({ length: o.length + 1 }, () => new Array(n.length + 1).fill(0));
  for (let i = o.length - 1; i >= 0; i--)
    for (let j = n.length - 1; j >= 0; j--)
      L[i][j] = o[i] === n[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops = [];
  let i = 0, j = 0;
  while (i < o.length && j < n.length) {
    if (o[i] === n[j]) ops.push([" ", o[i++]]), j++;
    else if (L[i + 1][j] >= L[i][j + 1]) ops.push(["-", o[i++]]);
    else ops.push(["+", n[j++]]);
  }
  while (i < o.length) ops.push(["-", o[i++]]);
  while (j < n.length) ops.push(["+", n[j++]]);
  return ops;
}
const lines = (t) => (t ? t.replace(/\n$/, "").split("\n") : []);
function unified(path, oldText, newText) {
  const o = lines(oldText), n = lines(newText);
  const ops = diffLines(o, n);
  const head = oldText
    ? `diff --git a/${path} b/${path}\nindex 3f1c2ab..9d04e77 100644\n--- a/${path}\n+++ b/${path}\n`
    : `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..9d04e77\n--- /dev/null\n+++ b/${path}\n`;
  return {
    diff: head + `@@ -${o.length ? 1 : 0},${o.length} +${n.length ? 1 : 0},${n.length} @@\n` + ops.map((x) => x[0] + x[1]).join("\n") + "\n",
    added: ops.filter((x) => x[0] === "+").length,
    removed: ops.filter((x) => x[0] === "-").length,
  };
}
function repoGit(branch, base, files = []) {
  return { isRepo: true, branch, base, hasUpstream: true, ahead: 0, behind: 0, files, pr: null, diffs: {} };
}
function addChange(sess, path, status, oldText, newText) {
  const g = sess.git;
  if (!g || !g.isRepo) return;
  const u = unified(path, oldText, newText);
  g.files = g.files.filter((f) => f.path !== path);
  g.files.push({ path, status, added: u.added, removed: u.removed });
  g.diffs[path] = u.diff;
}
function gitStatus(sess) {
  const g = sess.git;
  if (!g || !g.isRepo) return { isRepo: false, files: [], added: 0, removed: 0 };
  const { diffs, ...rest } = g;
  return {
    ...rest,
    added: g.files.reduce((n, f) => n + f.added, 0),
    removed: g.files.reduce((n, f) => n + f.removed, 0),
  };
}

/* ---------- the scripted turn ---------- */
const ANSWER = `I aligned the table columns and left the public API in place.

## What changed

- \`renderRow\` now takes the column widths and pads each cell.
- A new \`columnWidths\` helper measures every column once.
- \`renderTable\` computes widths before rendering rows.

| File | Change |
|---|---|
| \`src/orchestrator/render.ts\` | padding + width pass |
| \`src/orchestrator/render.test.ts\` | not touched |

One test still fails, and it failed before my change:

\`\`\`
render.test.ts > renders a wide table
  expected "a  b" to equal "a b"
\`\`\`

The test expects single-space joins. Say the word and I will update it. Background on the padding approach is in the [MDN padEnd reference](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/String/padEnd).`;

const LONG = Array.from({ length: 40 }, (_, i) =>
  `${i + 1}. Step ${i + 1}: checked \`module_${i + 1}.ts\` and found nothing that depends on the old single-space join, so the change is safe there.`,
).join("\n");

function chunks(text, size = 14) {
  const out = [];
  for (let i = 0; i < text.length; ) {
    const n = size + Math.floor(Math.random() * size);
    out.push(text.slice(i, i + n));
    i += n;
  }
  return out;
}

/** A turn is an async script. Every wait checks the turn is still the live one. */
function startTurn(sess, text) {
  const t = sess.thread;
  const turn = { cancelled: false, wake: null };
  sess.turn = turn;
  t.state.activeTurn = true;
  delete t.state.error;
  push(sess, { kind: "message", role: "user", text, streaming: false });

  const alive = () => sess.turn === turn && !turn.cancelled;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stream = async (role, body, delay = 70) => {
    const m = push(sess, { kind: "message", role, text: "", streaming: true });
    for (const c of chunks(body)) {
      await sleep(delay);
      if (!alive()) break;
      touch(sess, m, { text: m.text + c });
    }
    if (m.streaming) touch(sess, m, { streaming: false });
    return alive();
  };
  const tool = async (init, ms, done) => {
    const it = push(sess, { kind: "tool", status: "pending", detail: "", content: [], ...init });
    await sleep(250);
    if (!alive()) return null;
    touch(sess, it, { status: "in_progress" });
    await sleep(ms);
    if (!alive()) return null;
    touch(sess, it, { status: "completed", ...done });
    return it;
  };
  const finish = (reason) => {
    if (sess.turn !== turn) return;
    sess.turn = null;
    for (const m of t.items) if (m.kind === "message" && m.streaming) touch(sess, m, { streaming: false });
    t.state.activeTurn = false;
    t.state.usage = { used: Math.min(t.state.usage.size, t.state.usage.used + 21000 + Math.floor(Math.random() * 9000)), size: t.state.usage.size };
    if (reason === "refusal") push(sess, { kind: "notice", level: "error", text: "The agent declined to continue with this request." });
  };

  (async () => {
    const lower = text.toLowerCase();
    if (lower.includes("crash")) {
      await stream("agent", "Looking into it.");
      if (!alive()) return;
      sess.turn = null;
      t.state.activeTurn = false;
      t.state.error = "The agent process exited unexpectedly (code 1).";
      sess.meta.error = t.state.error;
      sess.meta.status = "exited";
      sess.meta.exitCode = 1;
      delete sess.meta.agentState;
      push(sess, { kind: "notice", level: "error", text: "The agent stopped responding and the session was closed." });
      return;
    }
    if (lower.includes("refuse")) {
      await sleep(600);
      if (alive()) finish("refusal");
      return;
    }
    if (lower.includes("long")) {
      if (await stream("agent", "Here is the full walk-through.\n\n" + LONG, 35)) finish("end_turn");
      return;
    }

    if (!(await stream("thought", "The user wants the table columns aligned. I should read render.ts first, find where rows are joined, then check which tests cover it before editing anything."))) return;

    const plan = push(sess, {
      kind: "plan",
      entries: [
        { content: "Read the table renderer", status: "in_progress", priority: "high" },
        { content: "Pad cells to the column width", status: "pending", priority: "high" },
        { content: "Run the render tests", status: "pending", priority: "medium" },
      ],
    });
    const step = (i) => touch(sess, plan, {
      entries: plan.entries.map((e, k) => ({ ...e, status: k < i ? "completed" : k === i ? "in_progress" : "pending" })),
    });

    if (!(await tool(
      { title: "Read render.ts", toolKind: "read", detail: "src/orchestrator/render.ts" }, 700,
      { content: [{ type: "text", text: OLD_RENDER }] },
    ))) return;
    if (!(await tool(
      { title: 'Search "renderRow"', toolKind: "search", detail: 'rg "renderRow" src/' }, 500,
      { content: [{ type: "text", text: "src/orchestrator/render.ts:1\nsrc/orchestrator/render.ts:7\nsrc/orchestrator/render.test.ts:12\nsrc/orchestrator/tui.ts:88" }] },
    ))) return;
    step(1);
    if (!(await stream("agent", "The renderer joins cells with a single space, so columns drift. I will measure each column once and pad the cells."))) return;

    // the edit needs permission; the turn waits here
    const path = "src/orchestrator/render.ts";
    const edit = push(sess, {
      kind: "tool", title: "Edit render.ts", toolKind: "edit", status: "pending", detail: path,
      content: [{ type: "diff", path, oldText: OLD_RENDER, newText: NEW_RENDER }],
      diffStat: (({ added, removed }) => ({ added, removed }))(unified(path, OLD_RENDER, NEW_RENDER)),
    });
    const perm = push(sess, {
      kind: "permission", title: "Edit src/orchestrator/render.ts", toolId: edit.id,
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "allow_always", name: "Always allow edits", kind: "allow_always" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
    await new Promise((r) => (turn.wake = r));
    turn.wake = null;
    if (!alive()) return;
    const choice = perm.options.find((o) => o.optionId === perm.resolved);
    if (!choice || choice.kind.startsWith("reject")) {
      touch(sess, edit, { status: "failed" });
      if (await stream("agent", "Understood, I left `render.ts` untouched. Tell me how you would like to proceed.")) finish("end_turn");
      return;
    }
    touch(sess, edit, { status: "in_progress" });
    await sleep(600);
    if (!alive()) return;
    touch(sess, edit, { status: "completed" });
    addChange(sess, path, "modified", OLD_RENDER, NEW_RENDER);
    step(2);

    // one tool fails
    const test = push(sess, { kind: "tool", title: "Run tests", toolKind: "execute", status: "pending", detail: "bun test src/orchestrator/render.test.ts", content: [] });
    await sleep(250);
    if (!alive()) return;
    touch(sess, test, { status: "in_progress" });
    await sleep(1400);
    if (!alive()) return;
    touch(sess, test, {
      status: "failed",
      content: [{ type: "text", text: 'bun test v1.2.4\n\nsrc/orchestrator/render.test.ts:\n✓ renders a row\n✗ renders a wide table\n  expected "a  b" to equal "a b"\n\n 1 pass\n 1 fail\nexit code 1' }],
    });
    touch(sess, plan, { entries: plan.entries.map((e) => ({ ...e, status: "completed" })) });
    if (await stream("agent", ANSWER, 45)) finish("end_turn");
  })().catch((err) => {
    console.error("turn script failed:", err);
    finish("end_turn");
  });
}

function cancelTurn(sess, { notice = true } = {}) {
  const t = sess.thread;
  const turn = sess.turn;
  if (turn) {
    turn.cancelled = true;
    sess.turn = null;
    if (turn.wake) turn.wake();
  }
  for (const it of t.items) {
    if (it.kind === "message" && it.streaming) touch(sess, it, { streaming: false });
    if (it.kind === "permission" && !it.resolved) touch(sess, it, { resolved: "cancelled" });
    // tools that were running stay as the agent last reported them (the
    // contract has no "cancelled" tool status), so the GUI must cope.
  }
  if (t.state.activeTurn) {
    t.state.activeTurn = false;
    if (notice) push(sess, { kind: "notice", level: "info", text: "Stopped." });
  }
}

/* ---------- seed data ---------- */
const REPO = `${HOME}/Documents/dev/claude-code-llm`;
function seed() {
  // 1. a finished conversation with every item kind
  const a = makeSession({ agent: "claude", cwd: REPO, name: "Align table columns", title: "Align table columns in the TUI renderer", ago: 42 * 60000 });
  a.git = repoGit("main", undefined, []);
  delete a.git.base;
  addChange(a, "src/orchestrator/tui.ts", "modified", "const GAP = 1;\n", "const GAP = 2;\nconst MIN_WIDTH = 4;\n");
  addChange(a, "src/orchestrator/web/a-very-long-directory-name/that-keeps-going/and-going/component-with-a-long-file-name.test.ts", "untracked", "", "test('x', () => {});\n");
  addChange(a, "docs/old-notes.md", "deleted", "# Notes\n\nold\n", "");
  a.git.ahead = 1;
  push(a, { kind: "message", role: "user", text: "Why is the session table in the TUI ragged? Have a look and tell me what you would change.", streaming: false });
  push(a, { kind: "message", role: "thought", text: "Start with tui.ts, then render.ts. The join is probably a fixed gap.", streaming: false });
  push(a, { kind: "tool", title: "Read tui.ts", toolKind: "read", status: "completed", detail: "src/orchestrator/tui.ts", content: [{ type: "text", text: "const GAP = 1;\n\nexport function drawSessions(list) {\n  // …\n}" }] });
  push(a, { kind: "tool", title: "List files", toolKind: "search", status: "completed", detail: "src/orchestrator/**/*.ts", content: [] });
  push(a, { kind: "tool", title: "Fetch blessed docs", toolKind: "fetch", status: "failed", detail: "https://github.com/chjj/blessed#table", content: [{ type: "text", text: "Request timed out after 30s" }] });
  push(a, { kind: "tool", title: "Edit tui.ts", toolKind: "edit", status: "completed", detail: "src/orchestrator/tui.ts", content: [{ type: "diff", path: "src/orchestrator/tui.ts", oldText: "const GAP = 1;\n", newText: "const GAP = 2;\nconst MIN_WIDTH = 4;\n" }], diffStat: { added: 2, removed: 1 } });
  const p = push(a, { kind: "permission", title: "Run bun test", options: [{ optionId: "y", name: "Yes", kind: "allow_once" }, { optionId: "n", name: "No", kind: "reject_once" }] });
  p.resolved = "y";
  push(a, { kind: "plan", entries: [{ content: "Find where rows are joined", status: "completed" }, { content: "Widen the gap", status: "completed" }, { content: "Align columns properly", status: "pending" }] });
  push(a, { kind: "message", role: "agent", streaming: false, text: "The table is ragged because rows are joined with a fixed gap (`GAP = 1`) and cells are never padded.\n\nI widened the gap as a first step. A proper fix pads every cell to its column width. Ask me to **align the columns** and I will do that next." });
  a.thread.state.usage = { used: 84000, size: 200000 };

  // 2. a worktree thread on its own branch with an open PR
  const b = makeSession({
    agent: "codex", cwd: `${HOME}/.maestro/worktrees/claude-code-llm/fix-daemon-reconnect`, name: "Fix daemon reconnect",
    git: { repo: REPO, branch: "maestro/fix-daemon-reconnect", worktree: `${HOME}/.maestro/worktrees/claude-code-llm/fix-daemon-reconnect`, base: "main" },
    ago: 3 * 3600000,
  });
  b.git = repoGit("maestro/fix-daemon-reconnect", "main");
  b.git.ahead = 2;
  b.git.behind = 1;
  b.git.pr = { url: "https://github.com/example/claude-code-llm/pull/41", number: 41, state: "open" };
  push(b, { kind: "message", role: "user", text: "The client hangs when the daemon restarts. Make it reconnect.", streaming: false });
  push(b, { kind: "message", role: "agent", streaming: false, text: "Done. The client now retries the socket with backoff and replays the pending request once." });

  // 3. a worktree thread with no PR yet and nothing sent
  const c = makeSession({
    agent: "claude", cwd: `${HOME}/.maestro/worktrees/claude-code-llm/palette`, name: "Command palette",
    git: { repo: REPO, branch: "maestro/palette", worktree: `${HOME}/.maestro/worktrees/claude-code-llm/palette`, base: "main" },
    ago: 9 * 60000,
  });
  c.git = repoGit("maestro/palette", "main");
  c.git.hasUpstream = false;

  // 4. more threads in the same project, to fill "Show N more"
  for (const [i, n] of ["Rename sg to maestro", "Document the contract", "Tidy the SSH helper", "Review transcript parser"].entries()) {
    const x = makeSession({ agent: i % 2 ? "gemini" : "claude", cwd: REPO, name: n, ago: (5 + i) * 3600000 });
    x.git = repoGit("main");
    delete x.git.base;
    push(x, { kind: "message", role: "user", text: n + ".", streaming: false });
    push(x, { kind: "message", role: "agent", text: "Done.", streaming: false });
  }

  // 5. a shell (PTY) and a folder that is not a repository
  const sh = makeSession({ agent: "bash", cwd: REPO, name: "shell", ago: 20 * 60000 });
  sh.git = repoGit("main");
  delete sh.git.base;
  sh.screen += "git status --short\r\n \x1b[31mM\x1b[0m src/orchestrator/tui.ts\r\n\x1b[31m??\x1b[0m src/orchestrator/CONTRACT.md\r\n" + sh.screen;
  const notes = makeSession({ agent: "claude", cwd: `${HOME}/Documents/notes`, name: "Summarise meeting notes", ago: 26 * 3600000 });
  notes.git = { isRepo: false };

  // 6. settled: one finished, one that could not start
  const done = makeSession({ agent: "claude", cwd: REPO, name: "Bump dependencies", ago: 2 * 86400000 });
  done.git = repoGit("main");
  push(done, { kind: "message", role: "user", text: "Bump the dev dependencies.", streaming: false });
  push(done, { kind: "message", role: "agent", text: "All dev dependencies are up to date.", streaming: false });
  Object.assign(done.meta, { status: "exited", exitCode: 0 });
  delete done.meta.agentState;
  const bad = makeSession({ agent: "gemini", cwd: REPO, name: "Port the CLI help", ago: 3 * 86400000 });
  bad.git = repoGit("main");
  Object.assign(bad.meta, { status: "exited", exitCode: 1, error: "gemini is not signed in. Run `gemini` in a terminal and sign in, then start a new thread." });
  bad.thread.state.error = bad.meta.error;
  delete bad.meta.agentState;
}
seed();

/* ---------- HTTP ---------- */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
      if (b.length > 2e6) reject(new Error("Request body too large"));
    });
    req.on("end", () => resolve(b));
    req.on("error", reject);
  });
}
function json(res, status, data) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function need(id) {
  const s = S.get(id);
  if (!s) throw new HttpError(404, "Session not found");
  return s;
}
function needAcp(id) {
  const s = need(id);
  if (s.meta.transport !== "acp") throw new HttpError(400, "Not a structured session");
  return s;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const routes = {
  "GET /api/agents": () => AGENTS,
  "GET /api/list": () => [...S.values()].map(metaOf).sort((x, y) => y.createdAt - x.createdAt),

  "POST /api/spawn": (_q, body) => {
    const info = AGENTS.find((a) => a.id === body.agent);
    if (!info) throw new HttpError(400, `Unknown agent: ${body.agent}`);
    if (!info.available) throw new HttpError(400, info.reason || `${info.name} is not available`);
    let cwd = body.cwd ? String(body.cwd).replace(/^~(?=\/|$)/, HOME) : REPO;
    if (/missing/.test(cwd)) throw new HttpError(400, `Folder not found: ${cwd}`);
    const inRepo = !/notes/.test(cwd);
    let git;
    if (body.worktree) {
      if (!inRepo) throw new HttpError(400, `${cwd} is not inside a git repository, so a worktree cannot be created.`);
      const slug = (body.name || "thread").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "thread";
      const worktree = `${HOME}/.maestro/worktrees/${cwd.split("/").pop()}/${slug}`;
      git = { repo: cwd, branch: `maestro/${slug}`, worktree, base: "main" };
      cwd = worktree;
    }
    const sess = makeSession({ agent: info.id, cwd, name: body.name, git });
    sess.git = inRepo ? repoGit(git ? git.branch : "main", git ? git.base : undefined) : { isRepo: false };
    if (git) sess.git.hasUpstream = false;
    else if (inRepo) delete sess.git.base;
    if (info.transport === "acp") {
      sess.meta.status = "starting";
      setTimeout(() => {
        if (sess.meta.status !== "starting") return;
        sess.meta.status = "running";
        if (body.prompt) startTurn(sess, String(body.prompt));
      }, 1800);
    } else if (body.prompt) {
      sess.screen += String(body.prompt) + "\r\n" + sess.screen;
    }
    return metaOf(sess);
  },

  "GET /api/thread": (q) => {
    const sess = needAcp(q.get("id"));
    const since = Number(q.get("since") || 0) || 0;
    const t = sess.thread;
    return { rev: t.rev, items: t.items.filter((i) => i.rev > since), state: t.state };
  },
  "POST /api/prompt": (_q, body) => {
    const sess = needAcp(body.id);
    if (sess.meta.status === "exited") throw new HttpError(400, "This session has ended");
    if (sess.meta.status === "starting") throw new HttpError(400, "The agent is still starting");
    if (sess.thread.state.activeTurn) throw new HttpError(409, "A turn is already running");
    if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "The message is empty");
    startTurn(sess, body.text);
    return { ok: true };
  },
  "POST /api/cancel": (_q, body) => {
    cancelTurn(needAcp(body.id));
    return { ok: true };
  },
  "POST /api/permission": (_q, body) => {
    const sess = needAcp(body.id);
    const item = sess.thread.items.find((i) => i.kind === "permission" && i.id === body.requestId);
    if (!item) throw new HttpError(404, "Permission request not found");
    if (item.resolved) throw new HttpError(409, "This request was already answered");
    if (body.optionId !== null && !item.options.some((o) => o.optionId === body.optionId)) throw new HttpError(400, "Unknown option");
    touch(sess, item, { resolved: body.optionId === null ? "cancelled" : body.optionId });
    if (sess.turn && sess.turn.wake) sess.turn.wake();
    return { ok: true };
  },
  "POST /api/config": (_q, body) => {
    const sess = needAcp(body.id);
    const opt = sess.thread.state.configOptions.find((o) => o.id === body.configId);
    if (!opt) throw new HttpError(400, `Unknown setting: ${body.configId}`);
    if (!opt.options.some((o) => o.value === body.value)) throw new HttpError(400, `${opt.name} has no option "${body.value}"`);
    opt.currentValue = body.value;
    return { ok: true };
  },
  "POST /api/kill": (_q, body) => {
    const sess = need(body.id);
    if (sess.thread) cancelTurn(sess, { notice: false });
    Object.assign(sess.meta, { status: "exited", exitCode: 0 });
    delete sess.meta.agentState;
    return { ok: true };
  },

  // PTY only
  "GET /api/screen": (q) => {
    const sess = need(q.get("id"));
    return { screen: sess.screen || "" };
  },
  "POST /api/send": (_q, body) => {
    const sess = need(body.id);
    if (sess.meta.transport !== "pty") throw new HttpError(400, "Not a terminal session");
    const prompt = `\x1b[32m${os.userInfo().username}\x1b[0m \x1b[34m${sess.meta.cwd.replace(HOME, "~")}\x1b[0m % `;
    sess.screen += `${body.data}\r\nzsh: preview server, nothing was run: ${body.data}\r\n${prompt}`;
    sess.meta.lastDataAt = now();
    return { ok: true };
  },
  "GET /api/messages": (q) => {
    need(q.get("id"));
    return { available: false, items: [] };
  },

  // git
  "GET /api/git/status": (q) => gitStatus(need(q.get("id"))),
  "GET /api/git/diff": (q) => {
    const sess = need(q.get("id"));
    const path = q.get("path") || "";
    if (!sess.git || !sess.git.isRepo) throw new HttpError(400, "Not a git repository");
    if (path.startsWith("/") || path.split("/").includes("..")) throw new HttpError(400, "The path must be inside the working folder");
    const diff = sess.git.diffs[path];
    if (diff == null) throw new HttpError(404, `No changes in ${path}`);
    // the long-named file stands in for a diff that hit the size cap
    return { diff, truncated: path.length > 80 };
  },
  "POST /api/git/action": async (_q, body) => {
    const sess = need(body.id);
    const g = sess.git;
    if (!g || !g.isRepo) throw new HttpError(400, "Not a git repository");
    const plan = { commit: ["commit"], push: ["push"], commit_push: ["commit", "push"], create_pr: ["pr"], commit_push_pr: ["commit", "push", "pr"] }[body.action];
    if (!plan) throw new HttpError(400, `Unknown action: ${body.action}`);
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (plan.includes("commit") && g.files.length && !message) throw new HttpError(400, "A commit message is required");
    const steps = [];
    const result = { ok: true, steps };
    for (const step of plan) {
      await wait(700);
      if (step === "commit") {
        if (!g.files.length) steps.push({ step, ok: true, message: "Nothing to commit" });
        else {
          const n = g.files.length;
          g.files = [];
          g.diffs = {};
          g.ahead = (g.ahead || 0) + 1;
          steps.push({ step, ok: true, message: `Committed ${n} ${n === 1 ? "file" : "files"} as ${Math.random().toString(16).slice(2, 9)}` });
        }
      } else if (step === "push") {
        if (/fail/i.test(message)) {
          steps.push({ step, ok: false, message: `Push rejected: the remote has commits that ${g.branch} does not. Pull first, then push again.` });
          result.ok = false;
          break;
        }
        const n = g.ahead || 0;
        const first = !g.hasUpstream;
        g.hasUpstream = true;
        g.ahead = 0;
        steps.push({ step, ok: true, message: first ? `Pushed ${g.branch} and set its upstream to origin/${g.branch}` : n ? `Pushed ${n} ${n === 1 ? "commit" : "commits"} to origin/${g.branch}` : "Everything up to date" });
      } else {
        if (!g.pr) g.pr = { url: `https://github.com/example/claude-code-llm/pull/${50 + Math.floor(Math.random() * 40)}`, number: 0, state: "open" };
        g.pr.number = Number(g.pr.url.split("/").pop());
        steps.push({ step, ok: true, message: `Pull request #${g.pr.number} is open` });
        result.prUrl = g.pr.url;
      }
    }
    return result;
  },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  try {
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(readFileSync(PAGE, "utf8")); // read per request: edits show on reload
      return;
    }
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return json(res, 404, { error: "Not found" });
    let body = {};
    if (req.method === "POST") {
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        throw new HttpError(400, "The request body is not valid JSON");
      }
    }
    json(res, 200, await handler(url.searchParams, body));
  } catch (err) {
    json(res, err instanceof HttpError ? err.status : 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.on("error", (err) => {
  console.error(err.code === "EADDRINUSE" ? `Port ${PORT} is in use. Pass another with --port.` : err.message);
  process.exit(1);
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`maestro web preview (fake data) → http://127.0.0.1:${PORT}`);
});
