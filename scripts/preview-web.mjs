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
//   prompt containing "slow"     → a turn that keeps working for ten minutes
//   message containing "fail" sent to a thread that is not running → the wake fails
//   more than 20 queued messages → "The queue is full"
//   an @path that is not in the fake file list → "File not found: <path>"
// Round 2 of the contract is implemented too: threads that are not running
// but can continue ("Rename sg to maestro", "Document the contract", and
// "Tidy the SSH helper", whose agent cannot restore its memory), the queue,
// slash commands, file search, message search, rename and remove.
// The seed also shows: a thread that needs you, one that keeps working, one
// that finishes a few seconds after the page first loads (→ "New"), several
// projects with diff stats, a permissive mode, and a terminal session with a
// transcript (Chat / Terminal switch).
//   commit message with "fail"   → the push step fails
//   folder containing "missing"  → spawn fails with "Folder not found"
//   "New worktree" outside a repo (folder containing "notes") → spawn fails
// Round 3 of the contract: a fake file tree (README.md and docs/*.md with
// headings, code files, docs/logo.png, a binary, an ignored node_modules and
// dist, docs/big-log.txt cut off), a commit log with refs, a pull request
// with checks on "Fix daemon reconnect" (its merge is refused: a check fails;
// a pull request made from the Changes panel merges), checkpoints per turn,
// settings kept in memory, a terminal per thread that answers a few commands
// (ls, pwd, echo, git status, clear, date), image attachments (Codex does not
// accept them), presence.
//   settings: an MCP server named "bad" → rejected with a 400
import http from "node:http";
import zlib from "node:zlib";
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
        { value: "bypassPermissions", name: "Bypass permissions", description: "Never asks. Use with care" },
      ],
    },
    { id: "model", name: "Model", category: "model", currentValue: models[0].value, options: models },
  ];
}

/* ---------- sessions ---------- */
/** id → { meta, thread?, git, screen?, chat?, turn? } */
const S = new Map();

function newThread(agent) {
  return { rev: 0, items: [], state: { activeTurn: false, configOptions: configFor(agent), usage: { used: 0, size: 200000 }, queued: [], commands: [], prompt: { image: agent !== "codex" } } };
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
/* ---------- round 2: commands, queue, wake ---------- */
const COMMANDS = [
  { name: "compact", description: "Summarise the conversation to free up context" },
  { name: "review", description: "Review the uncommitted changes", hint: "[focus]" },
  { name: "init", description: "Write an AGENTS.md for this repository" },
  { name: "test", description: "Run the tests and fix what fails", hint: "[path]" },
  { name: "commit", description: "Commit the changes with a written message" },
  { name: "clear", description: "Start over with an empty context" },
];
/** The agent sends its command list a moment after it is ready. */
function announceCommands(sess, ms = 1200) {
  setTimeout(() => {
    if (!S.has(sess.meta.id) || sess.meta.status !== "running") return;
    sess.thread.state.commands = COMMANDS;
    sess.thread.rev++;
  }, ms);
}
function enqueue(sess, text, images = 0) {
  const q = sess.thread.state.queued;
  if (q.length >= 20) throw new HttpError(409, "The queue is full");
  q.push({ id: uid("q"), text, ...(images ? { images } : {}) });
  if (images) (sess.queuedImages ||= new Map()).set(q[q.length - 1].id, images);
  sess.thread.rev++;
}
/** Send the oldest queued message when nothing is running. */
function drain(sess) {
  const t = sess.thread;
  if (sess.meta.status !== "running" || t.state.activeTurn || !t.state.queued.length) return;
  const next = t.state.queued.shift();
  t.rev++;
  const images = (sess.queuedImages && sess.queuedImages.get(next.id)) || 0;
  if (images) sess.queuedImages.delete(next.id);
  startTurn(sess, next.text, images);
}
/** Start the agent of a resumable session again. A queued message containing "fail" makes the wake fail. */
function wake(sess) {
  const m = sess.meta;
  m.status = "starting";
  m.resumable = false;
  delete m.error;
  delete m.exitCode;
  delete sess.thread.state.error;
  setTimeout(() => {
    if (!S.has(m.id) || m.status !== "starting") return;
    if (sess.thread.state.queued.some((q) => /fail/i.test(q.text))) {
      Object.assign(m, { status: "exited", exitCode: 1, resumable: true, error: `Could not start ${m.agent}: the agent exited during startup (code 1).` });
      delete m.agentState;
      push(sess, { kind: "notice", level: "error", text: m.error });
      return;
    }
    m.status = "running";
    if (sess.noMemory) {
      sess.noMemory = false;
      push(sess, { kind: "notice", level: "info", text: `${m.agent} could not restore its memory of this thread. It continues from here without the earlier messages.` });
    }
    announceCommands(sess);
    drain(sess);
  }, 1600);
}
/** As after a daemon restart: no agent process, the thread can be read and continued. */
function makeDormant(sess) {
  Object.assign(sess.meta, { status: "exited", exitCode: 0, resumable: true });
  delete sess.meta.agentState;
}
const FILES = [
  "README.md", "package.json", "bun.lock", "tsconfig.json", "AGENTS.md",
  "docs/roadmap.md", "docs/old-notes.md", "docs/design/tokens.md",
  "scripts/preview-web.mjs", "scripts/make-desktop-icon.mjs",
  "src/index.ts", "src/cli.ts",
  "src/orchestrator/CONTRACT.md", "src/orchestrator/protocol.ts", "src/orchestrator/paths.ts",
  "src/orchestrator/render.ts", "src/orchestrator/render.test.ts", "src/orchestrator/tui.ts",
  "src/orchestrator/web.ts", "src/orchestrator/web.test.ts", "src/orchestrator/files.ts", "src/orchestrator/files.test.ts",
  "src/orchestrator/web/app.html",
  "src/orchestrator/core/acp-session.ts", "src/orchestrator/core/acp-session.test.ts", "src/orchestrator/core/catalog.ts",
  "src/orchestrator/core/daemon.ts", "src/orchestrator/core/manager.ts", "src/orchestrator/core/session.ts",
  "src/orchestrator/core/store.ts", "src/orchestrator/core/store.test.ts", "src/orchestrator/core/search.ts",
  "src/orchestrator/core/search.test.ts", "src/orchestrator/core/thread.ts", "src/orchestrator/core/thread.test.ts",
  "src/orchestrator/core/testing/fake-agent.ts",
  "desktop/src-tauri/tauri.conf.json", "desktop/src-tauri/src/main.rs", "desktop/package.json",
];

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
/** A project whose totals are given, not computed (for the rail's diff stat). */
function statGit(branch, added, removed) {
  const g = repoGit(branch);
  delete g.base;
  if (added || removed) g.files = [{ path: "src/index.ts", status: "modified", added, removed }];
  g.diffs["src/index.ts"] = "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1,1 +1,1 @@\n-export {};\n+export default {};\n";
  return g;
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
function startTurn(sess, text, images = 0) {
  const t = sess.thread;
  const turn = { cancelled: false, wake: null };
  sess.turn = turn;
  t.state.activeTurn = true;
  delete t.state.error;
  takeCheckpoint(sess, text);
  push(sess, { kind: "message", role: "user", text, streaming: false, ...(images ? { images } : {}) });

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
    // only a normal end sends the next queued message; after a refusal the queue is kept
    else drain(sess);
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
      sess.meta.resumable = true; // a crashed agent can be started again; the queue is kept
      delete sess.meta.agentState;
      push(sess, { kind: "notice", level: "error", text: "The agent stopped responding and the session was closed." });
      return;
    }
    if (lower.includes("refuse")) {
      await sleep(600);
      if (alive()) finish("refusal");
      return;
    }
    if (lower.includes("slow")) {
      if (!(await stream("thought", "This needs the whole suite, which takes a while. Start it and wait."))) return;
      const it = push(sess, { kind: "tool", title: "Run the full test suite", toolKind: "execute", status: "pending", detail: "bun test", content: [] });
      await sleep(250);
      if (!alive()) return;
      touch(sess, it, { status: "in_progress" });
      await sleep(600000);
      if (!alive()) return;
      touch(sess, it, { status: "completed", content: [{ type: "text", text: "212 pass\n0 fail" }] });
      if (await stream("agent", "The full suite passes.")) finish("end_turn");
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
  // stop means stop: the queue goes too
  if (notice && t.state.queued.length) {
    t.state.queued = [];
    t.rev++;
  }
  if (t.state.activeTurn) {
    t.state.activeTurn = false;
    if (notice) push(sess, { kind: "notice", level: "info", text: "Stopped." });
  }
}

/* ---------- seed data ---------- */
const REPO = `${HOME}/Documents/dev/claude-code-llm`;
let needsYou = null, working = null, soonDone = null;
function seed() {
  // 1. a finished conversation with every item kind
  const a = makeSession({ agent: "claude", cwd: REPO, name: "Align table columns", title: "Align table columns in the TUI renderer", ago: 42 * 60000 });
  a.git = repoGit("main", undefined, []);
  delete a.git.base;
  addChange(a, "src/orchestrator/tui.ts", "modified", "const GAP = 1;\n", "const GAP = 2;\nconst MIN_WIDTH = 4;\n");
  addChange(a, "src/orchestrator/web/a-very-long-directory-name/that-keeps-going/and-going/component-with-a-long-file-name.test.ts", "untracked", "", "test('x', () => {});\n");
  addChange(a, "docs/old-notes.md", "deleted", "# Notes\n\nold\n", "");
  a.git.ahead = 1;
  let at = now() - 42 * 60000;
  const A = (item, dt = 1500) => push(a, { ...item, ts: (at += dt) });
  A({ kind: "message", role: "user", text: "Why is the session table in the TUI ragged? Fix it if it is small.", streaming: false }, 0);
  A({ kind: "message", role: "thought", text: "Start with tui.ts, then render.ts. The join is probably a fixed gap.\nCheck which tests cover the renderer before editing.", streaming: false });
  A({ kind: "tool", title: "Read tui.ts", toolKind: "read", status: "completed", detail: "src/orchestrator/tui.ts", content: [{ type: "text", text: "const GAP = 1;\n\nexport function drawSessions(list) {\n  // …\n}" }] });
  A({ kind: "tool", title: "Read render.ts", toolKind: "read", status: "completed", detail: "src/orchestrator/render.ts", content: [{ type: "text", text: OLD_RENDER }] });
  A({ kind: "tool", title: 'Search "renderRow"', toolKind: "search", status: "completed", detail: 'rg "renderRow" src/', content: [{ type: "text", text: "src/orchestrator/render.ts:1\nsrc/orchestrator/render.test.ts:12\nsrc/orchestrator/tui.ts:88" }] });
  A({ kind: "tool", title: "Fetch blessed docs", toolKind: "fetch", status: "failed", detail: "https://github.com/chjj/blessed#table", content: [{ type: "text", text: "Request timed out after 30s" }] });
  A({ kind: "message", role: "agent", streaming: false, text: "I found `renderRow` in `src/orchestrator/render.ts`. It is used by `tui.ts` too, so I kept the old call shape working." });
  A({ kind: "tool", title: "Edit render.ts", toolKind: "edit", status: "completed", detail: "src/orchestrator/render.ts", content: [{ type: "diff", path: "src/orchestrator/render.ts", oldText: OLD_RENDER, newText: NEW_RENDER }], diffStat: (({ added, removed }) => ({ added, removed }))(unified("x", OLD_RENDER, NEW_RENDER)) }, 2500);
  A({ kind: "tool", title: "Edit tui.ts", toolKind: "edit", status: "completed", detail: "src/orchestrator/tui.ts", content: [{ type: "diff", path: "src/orchestrator/tui.ts", oldText: "const GAP = 1;\n", newText: "const GAP = 2;\nconst MIN_WIDTH = 4;\n" }], diffStat: { added: 2, removed: 1 } });
  const p = A({ kind: "permission", title: "Run bun test", options: [{ optionId: "y", name: "Yes", kind: "allow_once" }, { optionId: "n", name: "No", kind: "reject_once" }] }, 500);
  p.resolved = "y";
  A({ kind: "tool", title: "Run", toolKind: "execute", status: "completed", detail: "bun test", content: [{ type: "text", text: "bun test v1.2.4\n\n 14 pass\n 0 fail" }] }, 2000);
  A({ kind: "plan", entries: [{ content: "Read the table renderer", status: "completed", priority: "high" }, { content: "Pad cells to the column width", status: "completed", priority: "high" }, { content: "Run the render tests", status: "completed", priority: "medium" }, { content: "Update the roadmap", status: "pending", priority: "low" }] }, 0);
  A({ kind: "message", role: "agent", streaming: false, text: "Done. Here is what changed:\n\n- `renderRow` now takes the column `widths`.\n- Existing callers keep working because the default is `0`.\n- All tests pass.\n\n| File | Change |\n|---|---|\n| `src/orchestrator/render.ts` | New `widths` parameter |\n| `src/orchestrator/tui.ts` | Wider gap |\n\nWant me to align the header row next?" }, 1200);
  addChange(a, "src/orchestrator/render.ts", "modified", OLD_RENDER, NEW_RENDER);
  a.thread.state.usage = { used: 84000, size: 200000 };
  a.checkpoints = [{ id: "1", turn: 1, ts: now() - 42 * 60000, label: "Why is the session table in the TUI ragged? Fix it if it is", files: 4 }];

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

  // 4. more threads in the same project, to fill "Show N more". The first three are
  // dormant, as every thread is after a daemon restart: not running, can continue.
  //   "Rename sg to maestro"   wakes fine
  //   "Document the contract"  wakes fine, unless the message contains "fail" (true for any wake)
  //   "Tidy the SSH helper"    wakes, but the agent could not restore its memory
  const ANSWERS = [
    "Renamed the binary and every mention in the docs. The old `sg` name still works as an alias until the next release.",
    "The contract now documents the thread shape, the queue and the HTTP routes. I left the PTY section as it was.",
    "The helper now reuses one control socket per host, so repeated commands do not reconnect.",
    "The transcript parser handles tool results split across lines. Two edge cases remain around ANSI resets.",
  ];
  for (const [i, n] of ["Rename sg to maestro", "Document the contract", "Tidy the SSH helper", "Review transcript parser"].entries()) {
    const x = makeSession({ agent: i % 2 ? "gemini" : "claude", cwd: REPO, name: n, ago: (5 + i) * 3600000 });
    x.git = repoGit("main");
    delete x.git.base;
    push(x, { kind: "message", role: "user", text: n + ".", streaming: false, ts: now() - (5 + i) * 3600000 });
    push(x, { kind: "message", role: "agent", text: ANSWERS[i], streaming: false, ts: now() - (5 + i) * 3600000 + 9000 });
    if (i < 3) makeDormant(x);
    if (i === 2) x.noMemory = true;
  }

  // 4b. other projects: different agents, statuses and diff stats
  const P = (dir) => `${HOME}/Documents/dev/${dir}`;
  const mk = (agent, dir, name, g, ago) => {
    const x = makeSession({ agent, cwd: P(dir), name, ago });
    x.git = g;
    return x;
  };
  const say = (x, q, r) => {
    push(x, { kind: "message", role: "user", text: q, streaming: false });
    if (r) push(x, { kind: "message", role: "agent", text: r, streaming: false });
  };
  say(mk("codex", "marketing-site", "Rebuild the pricing page", statGit("main", 27911, 6), 50 * 60000), "Rebuild the pricing page from the new copy.", "Done. The page is rebuilt from `content/pricing.md`.");
  say(mk("gemini", "billing-api", "Retry failed webhooks", statGit("main", 39, 10), 70 * 60000), "Retry webhooks that failed with a 5xx.", "Added a retry queue with backoff.");
  say(mk("opencode", "release-bot", "Draft the release notes", statGit("main", 0, 0), 4 * 3600000), "Draft the release notes for 0.9.", "Drafted in `RELEASES.md`.");
  say(mk("claude", "field-app", "Offline sync conflicts", statGit("main", 1, 0), 6 * 3600000), "How do we resolve offline sync conflicts?", "Last write wins today. I would move to per-field merges.");
  // needs you: the scripted turn stops at its permission request
  needsYou = mk("claude", "billing-api", "Fix clippy warnings", statGit("main", 39, 10), 4 * 60000);
  // working: a turn that keeps going
  working = mk("codex", "marketing-site", "Run the full test suite", statGit("main", 27911, 6), 2 * 60000);
  // new activity: its turn starts when the page first asks for the list, and ends a few seconds later
  soonDone = mk("gemini", "field-app", "Latest commit on main", statGit("main", 1, 0), 60000);

  // 5. a shell (PTY) and a folder that is not a repository
  const sh = makeSession({ agent: "bash", cwd: REPO, name: "shell", ago: 20 * 60000 });
  sh.git = repoGit("main");
  delete sh.git.base;
  sh.screen += "git status --short\r\n \x1b[31mM\x1b[0m src/orchestrator/tui.ts\r\n\x1b[31m??\x1b[0m src/orchestrator/CONTRACT.md\r\n" + sh.screen;
  const notes = makeSession({ agent: "claude", cwd: `${HOME}/Documents/notes`, name: "Summarise meeting notes", ago: 26 * 3600000 });
  notes.git = { isRepo: false };

  // 5b. a terminal agent (PTY) with a transcript: the Chat / Terminal switch
  const term = makeSession({ agent: "claude", transport: "pty", cwd: REPO, name: "Explain the daemon socket", ago: 15 * 60000 });
  term.git = repoGit("main");
  delete term.git.base;
  term.screen = "\x1b[38;5;208m✻\x1b[0m Welcome to \x1b[1mClaude Code\x1b[0m\r\n\r\n> How does the daemon socket work?\r\n\r\n● It is a unix socket that speaks NDJSON.\r\n\r\n> ";
  term.chat = [
    { kind: "user", text: "How does the daemon socket work?" },
    { kind: "tool", name: "Read", detail: "src/orchestrator/protocol.ts", status: "done" },
    { kind: "tool", name: "Grep", detail: "createServer", status: "done" },
    { kind: "assistant", text: "It is a unix socket that speaks **NDJSON**: one JSON request per line, one response per line, matched by `id`." },
  ];

  // 6. settled: one finished, one that could not start
  // 6. settled: sessions whose agent could never be launched (exited and not resumable)
  const done = makeSession({ agent: "codex", cwd: REPO, name: "Bump dependencies", ago: 2 * 86400000 });
  done.git = repoGit("main");
  Object.assign(done.meta, { status: "exited", exitCode: 1, error: "codex could not be started: npx is not on the PATH." });
  done.thread.state.error = done.meta.error;
  delete done.meta.agentState;
  const bad = makeSession({ agent: "gemini", cwd: REPO, name: "Port the CLI help", ago: 3 * 86400000 });
  bad.git = repoGit("main");
  Object.assign(bad.meta, { status: "exited", exitCode: 1, error: "gemini is not signed in. Run `gemini` in a terminal and sign in, then start a new thread." });
  bad.thread.state.error = bad.meta.error;
  delete bad.meta.agentState;
}
seed();
// running agents have announced their commands already
for (const sess of S.values()) if (sess.thread && sess.meta.status === "running") sess.thread.state.commands = COMMANDS;
startTurn(needsYou, "Fix the clippy warnings in the renderer.");
startTurn(working, "Run the slow full test suite and tell me what fails.");


/* ---------- round 3: workspace, terminal, attachments, settings, checkpoints ---------- */
function takeCheckpoint(sess, text) {
  if (!sess.git || !sess.git.isRepo) return; // checkpoints exist only in a git repository
  const list = (sess.checkpoints ||= []);
  const turn = sess.thread.items.filter((i) => i.kind === "message" && i.role === "user").length + 1;
  sess.cpSeq = (sess.cpSeq || 1) + 1;
  list.unshift({ id: String(sess.cpSeq), turn, ts: now(), label: String(text).replace(/\s+/g, " ").slice(0, 60), files: 0 }); // newest first
  if (list.length > 50) list.pop();
}
/** files that differ between a checkpoint and now: whatever changed since, in this fake */
function checkpointList(sess) {
  const n = sess.git && sess.git.isRepo ? sess.git.files.length : 0;
  return (sess.checkpoints || []).map((c) => ({ ...c, files: c.files || n }));
}

const EXTRA_FILES = [
  ".gitignore", ".env.example", "Cargo.toml", "LICENSE",
  "docs/architecture.md", "docs/logo.png", "docs/big-log.txt",
  "desktop/icons/icon.icns", "desktop/src-tauri/Cargo.toml",
  "scripts/release.sh", "config/ci.yml", "src/orchestrator/web/theme.css", "src/orchestrator/tools/sync.py", "src/orchestrator/tools/probe.go",
];
const IGNORED_FILES = ["node_modules/.package-lock.json", "node_modules/typescript/package.json", "node_modules/typescript/lib/typescript.js", "dist/bundle.js", "dist/bundle.js.map", ".env"];
const TREE_FILES = [...FILES, ...EXTRA_FILES, ...IGNORED_FILES];
const isIgnored = (p) => /^(node_modules|dist)(\/|$)/.test(p) || p === ".env";
function treeOf(dir) {
  const pre = dir ? dir.replace(/\/+$/, "") + "/" : "";
  const seen = new Map();
  for (const f of TREE_FILES) {
    if (!f.startsWith(pre)) continue;
    const rest = f.slice(pre.length), cut = rest.indexOf("/");
    const name = cut < 0 ? rest : rest.slice(0, cut);
    if (!seen.has(name)) seen.set(name, { name, path: pre + name, kind: cut < 0 ? "file" : "dir", ...(isIgnored(pre + name) ? { ignored: true } : {}) });
  }
  if (dir && !seen.size) throw new HttpError(404, "Folder not found.");
  const byName = (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  const all = [...seen.values()];
  return { entries: [...all.filter((e) => e.kind === "dir").sort(byName), ...all.filter((e) => e.kind === "file").sort(byName)], truncated: false };
}
/* a small PNG drawn here (a soft gradient with a slanted bar), so the image viewer has something real */
function crc32(buf) {
  let c, crc = ~0;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return ~crc >>> 0;
}
function png(w, h, px) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) raw.set(px(x, y), y * (w * 3 + 1) + 1 + x * 3);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const LOGO = png(320, 200, (x, y) => {
  const bar = Math.abs((x - 160) + (y - 100) * 0.35) % 64 < 22 && y > 50 && y < 150 && x > 70 && x < 250;
  return bar ? [229, 229, 230] : [13 + Math.round(x / 8), 40 + Math.round(y / 4), 110 + Math.round((x + y) / 6)];
});
const README = `# maestro

Run several coding agents side by side, each in its own thread, and keep an eye on all of them from one window.

## Install

\`\`\`sh
bun install
bun run build
maestro web --port 4123
\`\`\`

The web GUI is one file, \`src/orchestrator/web/app.html\`. It needs no build step.

## Concepts

### Threads

A thread is one conversation with one agent in one folder. Threads survive a daemon restart: the agent is started again when you send the next message.

### Worktrees

A thread can work in its own git worktree, on its own branch. Nothing it does touches your checkout until you merge.

- \`maestro spawn --worktree\` creates the worktree and the branch.
- The branch is named \`maestro/<slug>\`.
- Deleting a thread never deletes its worktree.

### Checkpoints

Before every turn maestro takes a snapshot of the working tree. **Restore** puts the files back as they were before a message.

## Agents

| Agent | Transport | Notes |
|---|---|---|
| Claude Code | acp | needs \`claude auth login\` |
| Codex | acp | |
| Gemini CLI | acp | |
| Shell | pty | your login shell |

## Keyboard

1. \`Cmd K\` opens the palette.
2. \`/\` at the start of a message lists the agent's commands.
3. \`@\` names a file.

## Contributing

Read the [contract](https://example.com/maestro/contract) first. It is the single source for the shapes shared by the daemon, the server and the GUI.

### Tests

Run \`bun test\`. Every route has a test in \`web.test.ts\`.

### Style

Short functions, plain names, no cleverness.

## License

MIT
`;
const RENDER_TS = `import type { Row, Cell } from "./protocol";

/** Width of the gap between two columns. */
const GAP = 2;
const MIN_WIDTH = 4;

export interface TableOptions {
  header?: boolean;
  maxWidth?: number;
}

function columnWidths(rows: Row[]): number[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.cells.forEach((c, i) => {
      widths[i] = Math.max(widths[i] ?? MIN_WIDTH, c.text.length);
    });
  }
  return widths;
}

export function renderRow(row: Row, widths: number[] = []): string {
  const cells = row.cells.map((c: Cell, i) => c.text.padEnd(widths[i] ?? 0));
  return cells.join(" ".repeat(GAP)).trimEnd();
}

// The header is underlined with dashes as wide as each column.
function renderHeader(row: Row, widths: number[]): string[] {
  const line = widths.map((w) => "-".repeat(w)).join(" ".repeat(GAP));
  return [renderRow(row, widths), line];
}

export function renderTable(rows: Row[], options: TableOptions = {}): string {
  if (rows.length === 0) return "";
  const widths = columnWidths(rows);
  const out: string[] = [];
  const [first, ...rest] = rows;
  if (options.header) out.push(...renderHeader(first, widths));
  else out.push(renderRow(first, widths));
  for (const row of rest) out.push(renderRow(row, widths));
  return out.join("\\n");
}

export class Table {
  private rows: Row[] = [];
  constructor(private readonly options: TableOptions = {}) {}
  add(...cells: string[]): this {
    this.rows.push({ cells: cells.map((text) => ({ text })) });
    return this;
  }
  toString(): string {
    return renderTable(this.rows, this.options);
  }
}
`;
// Files edited (or created) through POST /api/fs/file; the GUI reads them back.
// Keyed by path, value { text, mtime }. mtime starts fixed so a reopen matches.
const EDITS = new Map();
const MTIMES = new Map();
let mtimeSeq = now() - 3 * 86400000;
function fileMtime(path) {
  if (!MTIMES.has(path)) MTIMES.set(path, (mtimeSeq += 60000));
  return MTIMES.get(path);
}
function fileContent(path) {
  const ed = EDITS.get(path);
  if (!ed && !TREE_FILES.includes(path)) throw new HttpError(404, "File not found.");
  const ext = (/\.([a-z0-9]+)$/i.exec(path) || ["", ""])[1].toLowerCase();
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (ed) return { kind: "text", path, text: ed.text, size: Buffer.byteLength(ed.text), truncated: false, mtime: ed.mtime };
  if (path === "docs/logo.png") return { kind: "image", path, mime: "image/png", dataUrl: "data:image/png;base64," + LOGO.toString("base64"), size: LOGO.length };
  if (ext === "icns" || name === "bun.lock") return { kind: "binary", path, size: 184320 };
  if (path === "dist/bundle.js") return { kind: "binary", path, size: 9437184 }; // too large
  let text;
  if (path === "README.md") text = README;
  else if (path === "src/orchestrator/render.ts") text = RENDER_TS;
  else if (path === "docs/big-log.txt") text = Array.from({ length: 600 }, (_, i) => `2026-12-01T10:${String(i % 60).padStart(2, "0")}:00Z daemon tick ${i} sessions=3 rss=${180 + (i % 40)}MB`).join("\n");
  else if (ext === "md") text = `# ${name.replace(/\.md$/, "")}\n\nNotes for \`${path}\`.\n\n## Background\n\nWhy this exists and what it replaces.\n\n## Decisions\n\n- Keep the daemon small.\n- One socket, one protocol.\n\n### Open questions\n\nNone right now.\n\n## Next\n\n1. Write it down.\n2. Ship it.\n`;
  else if (ext === "json") text = JSON.stringify({ name: "maestro", version: "0.9.0", private: true, scripts: { build: "bun build src/index.ts --outdir dist", test: "bun test" }, dependencies: { "node-pty": "^1.0.0" } }, null, 2) + "\n";
  else if (ext === "ts" || ext === "mjs" || ext === "js") text = `// ${path}\nimport { join } from "node:path";\n\nexport const NAME = "${name}";\n\nexport function describe(root: string): string {\n  const full = join(root, NAME);\n  if (!full) throw new Error("no path");\n  return \`\${NAME} lives at \${full}\`;\n}\n\nexport default describe;\n`;
  else if (ext === "rs") text = `// ${path}\nuse std::path::PathBuf;\n\nfn main() {\n    let root = PathBuf::from(".");\n    println!("{}", root.display());\n}\n`;
  else if (ext === "py") text = `# ${path}\nimport sys\n\ndef main(argv):\n    print("sync", len(argv))\n    return 0\n\nif __name__ == "__main__":\n    sys.exit(main(sys.argv))\n`;
  else if (ext === "html") text = `<!doctype html>\n<html lang="en">\n<head><title>maestro</title></head>\n<body><script>alert("this is file content, it must never run")</script></body>\n</html>\n`;
  else if (ext === "css") text = `:root {\n  --bg: #08090a;\n  --fg: #e5e5e6;\n}\n\nbody {\n  background: var(--bg);\n  color: var(--fg);\n}\n`;
  else if (ext === "yml" || ext === "toml") text = `name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bun test\n`;
  else if (ext === "sh") text = `#!/bin/sh\nset -eu\nbun test\nbun run build\necho "released"\n`;
  else text = `${name}\n`;
  return { kind: "text", path, text, size: Buffer.byteLength(text), truncated: path === "docs/big-log.txt", mtime: fileMtime(path) };
}
function relPath(p, what = "path") {
  p = String(p ?? "");
  if (p.startsWith("/") || p.split("/").includes("..")) throw new HttpError(400, `The ${what} must stay inside the working folder: ${p}`);
  return p.replace(/^\.\//, "").replace(/\/+$/, "");
}

const AUTHORS = ["Gian", "Mara Oduya", "Tobias Renner"];
const SUBJECTS = [
  "feat: desktop app, Troupe-style GUI, persistent threads, queue, commands, files, search",
  "feat: structured agent sessions over ACP, git panel, new thread UI",
  "feat: real chat from claude transcripts, new sidebar and launcher",
  "fix(web): keep scroll position when a thread polls (#48)",
  "feat: chat-style thread view on Troupe design tokens",
  "feat: rebuild web GUI as t3code-style thread layout",
  "fix(acp): settle pending tools when a turn is cancelled (#46)",
  "refactor(daemon): one NDJSON reader for socket and stdio",
  "fix: expand a leading ~ in spawn cwd (#44)",
  "feat(git): commit, push and open a pull request from the panel (#43)",
  "test: cover the queue across a daemon restart",
  "fix(tui): align the session table columns",
  "docs: write the contract down",
  "feat(search): message search across every thread (#40)",
  "chore: bump node-pty to 1.0",
  "fix(web): refuse requests from other origins",
  "feat: worktree per thread",
  "fix(pty): type the first prompt after the program printed",
  "feat: maestro attach",
  "initial commit <script>alert(1)</script>",
];
function commitLog() {
  const out = [];
  let ts = now() - 50 * 60000;
  for (let i = 0; i < 44; i++) {
    const sha = Array.from({ length: 40 }, (_, k) => "0123456789abcdef"[(i * 7 + k * 13 + (i + 1) * (k + 3)) % 16]).join("");
    out.push({ sha, short: sha.slice(0, 7), subject: SUBJECTS[i % SUBJECTS.length] + (i >= SUBJECTS.length ? ` (${i})` : ""), author: AUTHORS[i % 5 === 3 ? 1 : i % 7 === 5 ? 2 : 0], ts, refs: [] });
    ts -= (i < 4 ? 50 : i < 12 ? 190 : 900) * 60000;
  }
  return out;
}
const LOG = commitLog();
function logFor(sess) {
  const g = sess.git;
  const list = LOG.map((c) => ({ ...c, refs: [] }));
  const br = g.branch || "main";
  if (g.base) {
    list[0].refs = ["HEAD", br];
    list[2].refs = [g.base, "origin/" + g.base];
  } else {
    list[0].refs = ["HEAD", br];
    list[g.ahead ? 1 : 0].refs.push("origin/" + br, "origin/HEAD");
  }
  list[6].refs.push("tag: v0.9.0");
  return list;
}
function prDetails(sess) {
  const g = sess.git;
  if (!g || !g.isRepo) return { pr: null, reason: "This folder is not a git repository." };
  if (!g.pr) return { pr: null, reason: "No pull request for this branch." };
  const seeded = g.pr.number === 41;
  const run = (n) => `https://github.com/example/claude-code-llm/actions/runs/${n}`;
  return { pr: {
    number: g.pr.number, url: g.pr.url, title: seeded ? "Reconnect the client when the daemon restarts" : `Changes from ${g.branch}`,
    state: g.pr.state, draft: false, base: g.base || "main", head: g.branch, mergeable: seeded ? "MERGEABLE" : "MERGEABLE",
    checks: seeded
      ? [{ name: "build", status: "pass", url: run(101) }, { name: "test (ubuntu)", status: "pass", url: run(102) }, { name: "test (macos)", status: "pending", url: run(103) },
         { name: "lint", status: "fail", url: run(104) }, { name: "typecheck", status: "pass" }, { name: "deploy preview", status: "skipped" }]
      : [{ name: "build", status: "pass", url: run(201) }, { name: "test", status: "pass", url: run(202) }],
  } };
}

// The repository root a session belongs to (the main checkout, not a worktree).
function repoRoot(sess) {
  const g = sess.meta.git;
  return (g && g.repo) || sess.meta.cwd;
}
// Branches + worktrees for a session's repository, gathered from every session of that repo.
function branchesFor(sess) {
  if (!sess.git || !sess.git.isRepo) return { isRepo: false, branches: [], worktrees: [] };
  const root = repoRoot(sess);
  const worktrees = [{ path: root, branch: "main", main: true }];
  const seen = new Set([root]);
  const branchSet = new Map(); // name -> {upstream, ahead, behind, lastCommit}
  branchSet.set("main", { upstream: "origin/main", ahead: 0, behind: 0, lastCommit: now() - 50 * 60000 });
  for (const x of S.values()) {
    if (x.meta.attachedTo) continue;
    if (repoRoot(x) !== root) continue;
    const g = x.meta.git;
    if (g && g.worktree && !seen.has(g.worktree)) {
      seen.add(g.worktree);
      worktrees.push({ path: g.worktree, branch: g.branch, main: false });
    }
    const b = (x.git && x.git.branch) || (g && g.branch);
    if (b && !branchSet.has(b)) branchSet.set(b, {
      upstream: (x.git && x.git.hasUpstream === false) ? undefined : "origin/" + b,
      ahead: (x.git && x.git.ahead) || 0, behind: (x.git && x.git.behind) || 0, lastCommit: now() - 9 * 60000,
    });
  }
  // a couple of extra local branches with no thread, so the menu has choices
  for (const extra of ["develop", "release/0.9"]) if (!branchSet.has(extra)) branchSet.set(extra, { upstream: "origin/" + extra, ahead: 0, behind: 0, lastCommit: now() - 8 * 3600000 });
  const current = sess.git.branch;
  const branches = [...branchSet].map(([name, info]) => ({ name, current: name === current, ...info }))
    .sort((a, b) => (b.current ? 1 : 0) - (a.current ? 1 : 0) || b.lastCommit - a.lastCommit);
  return { isRepo: true, current, branches, worktrees };
}

let SETTINGS = { textSize: "normal", theme: "dark", notify: { needsYou: true, done: true },
  mcpServers: [{ id: "mcp_1", name: "filesystem", enabled: true, command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "."], env: {} },
    { id: "mcp_2", name: "github", enabled: false, command: "github-mcp-server", args: ["stdio"], env: { GITHUB_TOKEN: "set-me" } }] };
function mergeSettings(body) {
  const next = structuredClone(SETTINGS);
  if (body.defaultAgent === null) delete next.defaultAgent;
  else if (body.defaultAgent !== undefined) {
    if (typeof body.defaultAgent !== "string" || !AGENTS.some((a) => a.id === body.defaultAgent)) throw new HttpError(400, "defaultAgent: unknown agent");
    next.defaultAgent = body.defaultAgent;
  }
  if (body.textSize !== undefined) {
    if (!["small", "normal", "large"].includes(body.textSize)) throw new HttpError(400, "textSize must be small, normal or large");
    next.textSize = body.textSize;
  }
  if (body.theme !== undefined) {
    if (!["dark", "light"].includes(body.theme)) throw new HttpError(400, "theme must be dark or light");
    next.theme = body.theme;
  }
  if (body.notify !== undefined) {
    const n = body.notify;
    if (!n || typeof n !== "object") throw new HttpError(400, "notify must be an object");
    for (const k of ["needsYou", "done"]) if (n[k] !== undefined) {
      if (typeof n[k] !== "boolean") throw new HttpError(400, `notify.${k} must be true or false`);
      next.notify[k] = n[k];
    }
  }
  if (body.mcpServers !== undefined) {
    const list = body.mcpServers;
    if (!Array.isArray(list) || list.length > 30) throw new HttpError(400, "mcpServers: at most 30 servers");
    const names = new Set();
    next.mcpServers = list.map((m, i) => {
      const name = typeof m?.name === "string" ? m.name.trim() : "";
      if (name.length < 1 || name.length > 60) throw new HttpError(400, `mcpServers[${i}].name needs 1 to 60 characters`);
      if (names.has(name)) throw new HttpError(400, `mcpServers[${i}].name: "${name}" is used twice`);
      if (name === "bad") throw new HttpError(400, `mcpServers[${i}].name: "bad" is not allowed in the preview`);
      names.add(name);
      if (typeof m.command !== "string" || !m.command.trim()) throw new HttpError(400, `mcpServers[${i}].command must not be empty`);
      if (!Array.isArray(m.args) || m.args.some((a) => typeof a !== "string")) throw new HttpError(400, `mcpServers[${i}].args must be a list of strings`);
      if (!m.env || typeof m.env !== "object" || Object.values(m.env).some((v) => typeof v !== "string")) throw new HttpError(400, `mcpServers[${i}].env must map names to strings`);
      return { id: typeof m.id === "string" && m.id ? m.id : uid("mcp"), name, enabled: m.enabled !== false, command: m.command.trim(), args: m.args, env: m.env };
    });
  }
  SETTINGS = next;
  return SETTINGS;
}
const PRESENCE = new Map();

/* the thread's helper terminal: a toy shell that answers a few commands */
function shellPrompt(cwd) {
  return `\x1b[32m${os.userInfo().username}\x1b[0m \x1b[34m${cwd.replace(HOME, "~")}\x1b[0m % `;
}
/* what one command prints (no trailing prompt), with a little colour */
function shellOutput(sess, cmd) {
  const [bin, ...rest] = cmd.split(/\s+/);
  if (!cmd) return "";
  if (bin === "pwd") return sess.meta.cwd;
  if (bin === "echo") return rest.join(" ").replace(/^["']|["']$/g, "");
  if (bin === "date") return new Date().toString();
  if (bin === "ls") return treeOf(rest.find((a) => !a.startsWith("-")) || "").entries.filter((e) => !e.ignored).map((e) => (e.kind === "dir" ? `\x1b[34m${e.name}/\x1b[0m` : e.name)).join("  ");
  if (bin === "colors" || bin === "color") return "\x1b[31mred\x1b[0m \x1b[32mgreen\x1b[0m \x1b[33myellow\x1b[0m \x1b[34mblue\x1b[0m \x1b[35mmagenta\x1b[0m \x1b[36mcyan\x1b[0m \x1b[1mbold\x1b[0m \x1b[7minverse\x1b[0m \x1b[90mdim\x1b[0m";
  if (cmd === "git status" || cmd === "git status --short") {
    const owner = S.get(sess.meta.attachedTo) || sess;
    const files = (owner.git && owner.git.files) || [];
    return files.length ? files.map((f) => ` \x1b[31m${f.status === "untracked" ? "??" : f.status[0].toUpperCase()}\x1b[0m ${f.path}`).join("\r\n") : "nothing to commit, working tree clean";
  }
  if (bin === "size") return `\x1b[33m${sess.meta.cols || 80}\x1b[0m cols, \x1b[33m${sess.meta.rows || 24}\x1b[0m rows`;
  return `zsh: command not found: ${bin}  \x1b[2m(the preview knows ls, pwd, echo, date, colors, git status, size, clear)\x1b[0m`;
}
/* append to the stored screen and push a data event to every open SSE stream */
function termEmit(sess, str) {
  if (!str) return;
  sess.screen = (sess.screen || "") + str;
  if (sess.screen.length > 200000) sess.screen = sess.screen.slice(-120000);
  for (const res of sess.streams || []) { try { res.write(sseEvent("data", { d: str })); } catch {} }
}
function runLine(sess, line) {
  const cmd = String(line).trim();
  if (cmd === "clear") { sess.screen = ""; termEmit(sess, "\x1b[2J\x1b[3J\x1b[H"); termEmit(sess, shellPrompt(sess.meta.cwd)); return; }
  if (cmd === "exit") { termEmit(sess, "exit\r\n"); Object.assign(sess.meta, { status: "exited", exitCode: 0 }); closeStreams(sess, 0); return; }
  const out = shellOutput(sess, cmd);
  termEmit(sess, (out ? out + "\r\n" : "") + shellPrompt(sess.meta.cwd));
}
/* tell every open stream the shell ended, then close them */
function closeStreams(sess, code) {
  for (const res of sess.streams || []) { try { res.write(sseEvent("exit", { code })); res.end(); } catch {} }
  if (sess.streams) sess.streams.clear();
}
/* feed raw input; echoes like a cooked tty, runs a line on Enter */
function feedTerminal(sess, data, enter) {
  if (enter) { termEmit(sess, String(data) + "\r\n"); runLine(sess, data); return; }
  sess.line = sess.line || "";
  for (const ch of String(data)) {
    if (ch === "\r" || ch === "\n") { termEmit(sess, "\r\n"); const l = sess.line; sess.line = ""; runLine(sess, l); }
    else if (ch === "\x7f" || ch === "\b") { if (sess.line) { sess.line = sess.line.slice(0, -1); termEmit(sess, "\b \b"); } }
    else if (ch === "\x03") { termEmit(sess, "^C\r\n"); sess.line = ""; termEmit(sess, shellPrompt(sess.meta.cwd)); }
    else if (ch === "\x15") { while (sess.line) { sess.line = sess.line.slice(0, -1); termEmit(sess, "\b \b"); } }
    else if (ch >= " ") { sess.line += ch; termEmit(sess, ch); }
  }
}

/* ---------- HTTP ---------- */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
      if (b.length > 56e6) reject(new Error("Request body too large")); // 40 MB of images as base64
    });
    req.on("end", () => resolve(b));
    req.on("error", reject);
  });
}
function json(res, status, data) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}
function sseEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
/* GET /vendor/<name>: the browser builds of @xterm/xterm and @xterm/addon-fit,
   from a fixed table (never a path from the request). 404 when not installed. */
const VENDOR = {
  "/vendor/xterm.js": { file: "@xterm/xterm/lib/xterm.js", type: "text/javascript; charset=utf-8" },
  "/vendor/xterm.css": { file: "@xterm/xterm/css/xterm.css", type: "text/css; charset=utf-8" },
  "/vendor/addon-fit.js": { file: "@xterm/addon-fit/lib/addon-fit.js", type: "text/javascript; charset=utf-8" },
};
const NODE_MODULES = fileURLToPath(new URL("../node_modules/", import.meta.url));
function serveVendor(res, pathname) {
  const v = VENDOR[pathname];
  if (!v) return json(res, 404, { error: "Not found" });
  let buf;
  try { buf = readFileSync(NODE_MODULES + v.file); }
  catch { return json(res, 404, { error: "The terminal package is not installed. Run `bun add @xterm/xterm @xterm/addon-fit`." }); }
  res.writeHead(200, { "content-type": v.type, "cache-control": "public, max-age=604800" });
  res.end(buf);
}
/* GET /api/pty/stream?id=: text/event-stream for a PTY session */
function serveStream(req, res, q) {
  const id = q.get("id");
  const sess = S.get(id);
  if (!sess) return json(res, 404, { error: `No session ${id}` });
  if (sess.meta.transport !== "pty") return json(res, 400, { error: "Not a terminal session" });
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
  res.write(": open\n\n");
  res.write(sseEvent("screen", { d: sess.screen || "", cols: sess.meta.cols || 80, rows: sess.meta.rows || 24 }));
  (sess.streams ||= new Set()).add(res);
  const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 12000);
  const end = () => { clearInterval(ping); if (sess.streams) sess.streams.delete(res); };
  req.on("close", end);
  req.on("error", end);
  // if the session has already exited, report it and close
  if (sess.meta.status === "exited") { res.write(sseEvent("exit", { code: sess.meta.exitCode || 0 })); res.end(); end(); }
}
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function need(id) {
  const s = S.get(id);
  if (!s) throw new HttpError(404, `No session ${id}`);
  return s;
}
/** workspace routes answer 404 "Thread not found." for an unknown id */
function thread(id) {
  const s = S.get(id);
  if (!s) throw new HttpError(404, "Thread not found.");
  return s;
}
function needAcp(id) {
  const s = need(id);
  if (s.meta.transport !== "acp") throw new HttpError(400, "Not a structured session");
  return s;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// A made-up folder tree for the launcher's folder picker (GET /api/browse).
const BROWSE_TREE = {
  "": ["Desktop", "Documents", "Downloads", "dev", "notes"],
  dev: ["billing-api", "claude-code-llm", "field-app", "marketing-site", "release-bot", "sandbox"],
  "dev/sandbox": ["experiments", "scratch"],
  Documents: ["contracts", "design"],
};
const BROWSE_REPOS = new Set(["dev/billing-api", "dev/claude-code-llm", "dev/field-app", "dev/marketing-site", "dev/release-bot"]);
function browse(q) {
  let wanted = (q.get("path") || "").trim() || HOME;
  wanted = wanted.replace(/^~(?=\/|$)/, HOME);
  if (!wanted.startsWith("/")) throw new HttpError(400, "Give the full path of the folder, starting with / or ~.");
  wanted = wanted.replace(/\/+$/, "") || "/";
  if (wanted !== HOME && !wanted.startsWith(HOME + "/")) {
    // above the home folder: just enough to walk back down
    const parts = HOME.split("/").filter(Boolean), at = wanted === "/" ? [] : wanted.split("/").filter(Boolean);
    if (at.some((x, i) => parts[i] !== x)) throw new HttpError(404, `Folder not found: ${wanted}`);
    const next = parts[at.length];
    return { path: wanted, parent: at.length ? "/" + at.slice(0, -1).join("/") : null, home: HOME, repo: false,
      entries: next ? [{ name: next, path: (wanted === "/" ? "" : wanted) + "/" + next, repo: false }] : [], truncated: false };
  }
  const rel = wanted === HOME ? "" : wanted.slice(HOME.length + 1);
  if (rel && !(rel in BROWSE_TREE) && !Object.values(BROWSE_TREE).some((kids, i) => kids.includes(rel.split("/").pop()) && (Object.keys(BROWSE_TREE)[i] ? Object.keys(BROWSE_TREE)[i] + "/" : "") + rel.split("/").pop() === rel)) {
    throw new HttpError(404, `Folder not found: ${wanted}`);
  }
  const names = (BROWSE_TREE[rel] || []).concat(q.get("hidden") === "1" && !rel ? [".config", ".maestro"] : []).sort((x, y) => x.localeCompare(y, undefined, { sensitivity: "base" }));
  return { path: wanted, parent: wanted === "/" ? null : wanted.slice(0, wanted.lastIndexOf("/")) || "/", home: HOME, repo: BROWSE_REPOS.has(rel),
    entries: names.map((name) => ({ name, path: wanted + "/" + name, repo: BROWSE_REPOS.has((rel ? rel + "/" : "") + name) })), truncated: false };
}

const routes = {
  "GET /api/browse": (q) => browse(q),
  "GET /api/agents": () => AGENTS,
  "GET /api/list": () => {
    if (soonDone) {
      const sess = soonDone;
      soonDone = null;
      startTurn(sess, "What is the latest commit on main? Take the long way.");
    }
    return [...S.values()].map(metaOf).sort((x, y) => y.createdAt - x.createdAt);
  },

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
      sess.thread.state.prompt = { image: false }; // not known until the agent is ready
      setTimeout(() => {
        if (sess.meta.status !== "starting") return;
        sess.meta.status = "running";
        sess.thread.state.prompt = { image: info.id !== "codex" };
        sess.thread.rev++;
        announceCommands(sess);
        if (body.prompt) startTurn(sess, String(body.prompt));
        else drain(sess);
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
    if (typeof body.text !== "string" || !body.text.trim()) throw new HttpError(400, "The message is empty");
    if (body.files !== undefined) {
      if (!Array.isArray(body.files) || body.files.length > 20) throw new HttpError(400, "At most 20 files can go with a message.");
      for (const f of body.files) if (!TREE_FILES.includes(f)) throw new HttpError(400, `File not found: ${f}`);
    }
    let images = 0;
    if (body.images !== undefined) {
      if (!Array.isArray(body.images) || body.images.length > 6) throw new HttpError(400, "At most 6 images can go with a message.");
      let total = 0;
      for (const [i, im] of body.images.entries()) {
        if (!im || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(im.mime)) throw new HttpError(400, `Image ${i + 1} must be PNG, JPEG, GIF or WebP.`);
        if (typeof im.data !== "string" || /^data:/.test(im.data)) throw new HttpError(400, `Image ${i + 1} must be base64 without a data: prefix.`);
        if (im.data.length * 0.75 > 5 * 1024 * 1024) throw new HttpError(400, `Image ${i + 1} is too large (at most 5 MB).`);
        total += im.data.length * 0.75;
      }
      if (total > 20 * 1024 * 1024) throw new HttpError(400, "The images are too large together (at most 20 MB in one message).");
      images = body.images.length;
      if (images && !sess.thread.state.prompt.image) throw new HttpError(400, `${sess.meta.agent} does not accept images.`);
    }
    const m = sess.meta;
    if (m.status === "exited") {
      if (!m.resumable) throw new HttpError(400, "This session has ended");
      enqueue(sess, body.text, images); // sent once the agent is back
      wake(sess);
      return { ok: true, queued: true };
    }
    if (m.status === "starting" || sess.thread.state.activeTurn || sess.thread.state.queued.length) {
      // behind whatever is already waiting (a queue kept after a failed turn goes first)
      enqueue(sess, body.text, images);
      drain(sess);
      return { ok: true, queued: true };
    }
    startTurn(sess, body.text, images);
    return { ok: true, queued: false };
  },
  "POST /api/unqueue": (_q, body) => {
    const sess = needAcp(body.id);
    const q = sess.thread.state.queued;
    const i = q.findIndex((x) => x.id === body.queueId);
    if (i < 0) throw new HttpError(400, "That message is no longer in the queue");
    q.splice(i, 1);
    sess.thread.rev++;
    return { ok: true };
  },
  "POST /api/resume": (_q, body) => {
    const sess = needAcp(body.id);
    if (sess.meta.status !== "exited" || !sess.meta.resumable) throw new HttpError(400, "This session is not waiting to be resumed");
    wake(sess);
    return { ok: true };
  },
  "POST /api/remove": (_q, body) => {
    const sess = need(body.id);
    if (sess.thread) cancelTurn(sess, { notice: false });
    closeStreams(sess, 0);
    S.delete(body.id);
    for (const [k, x] of S) if (x.meta.attachedTo === body.id) { closeStreams(x, 0); S.delete(k); } // its helper terminal ends with it
    return { ok: true };
  },
  "POST /api/rename": (_q, body) => {
    const sess = need(body.id);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 1 || name.length > 120) throw new HttpError(400, "A name needs 1 to 120 characters.");
    sess.meta.name = name;
    return { ok: true };
  },
  "GET /api/files": (q) => {
    const sess = need(q.get("id"));
    if (/missing/.test(sess.meta.cwd)) throw new HttpError(400, "The working folder no longer exists.");
    const s = (q.get("q") || "").toLowerCase();
    const base = (p) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();
    const hits = [...FILES, ...EXTRA_FILES].filter((p) => p.toLowerCase().includes(s));
    // a match in the file name first, then shorter paths
    hits.sort((a, b) => (base(b).includes(s) ? 1 : 0) - (base(a).includes(s) ? 1 : 0) || a.length - b.length || a.localeCompare(b));
    return { files: hits.slice(0, 50) };
  },
  "GET /api/search": (q) => {
    const s = (q.get("q") || "").trim().toLowerCase();
    if (s.length < 2 || s.length > 200) return { matches: [] };
    const matches = [];
    const all = [...S.values()].filter((x) => x.thread).sort((a, b) => b.meta.createdAt - a.meta.createdAt);
    for (const sess of all) {
      let n = 0;
      for (const it of sess.thread.items) {
        if (it.kind !== "message" || it.role === "thought") continue;
        const flat = String(it.text).replace(/\s+/g, " ");
        const at = flat.toLowerCase().indexOf(s);
        if (at < 0) continue;
        const from = Math.max(0, at - 60);
        matches.push({ id: sess.meta.id, itemId: it.id, role: it.role, snippet: (from ? "…" : "") + flat.slice(from, from + 160) + (from + 160 < flat.length ? "…" : "") });
        if (++n >= 3 || matches.length >= 50) break;
      }
      if (matches.length >= 50) break;
    }
    return { matches };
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
    closeStreams(sess, 0);
    Object.assign(sess.meta, { status: "exited", exitCode: 0 });
    // the agent stops, the thread stays and can be continued (PTY sessions just end)
    if (sess.thread) sess.meta.resumable = true;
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
    if (sess.meta.status === "exited") throw new HttpError(400, "This terminal has ended");
    // the toy shell echoes and runs lines; raw keystrokes (enter:false) come from xterm.js
    feedTerminal(sess, body.data, !!body.enter);
    sess.meta.lastDataAt = now();
    return { ok: true };
  },
  "GET /api/messages": (q) => {
    const sess = need(q.get("id"));
    return sess.chat ? { available: true, items: sess.chat } : { available: false, items: [] };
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
  // round 3
  "GET /api/fs/tree": (q) => {
    const sess = thread(q.get("id"));
    if (/missing/.test(sess.meta.cwd)) throw new HttpError(400, "The working folder no longer exists.");
    return treeOf(relPath(q.get("path") || "", "folder"));
  },
  "GET /api/fs/file": async (q) => {
    thread(q.get("id"));
    await wait(120);
    return fileContent(relPath(q.get("path")));
  },
  // round 4: saving a file. `text` containing "conflict" simulates a disk change (409).
  "POST /api/fs/file": async (_q, body) => {
    thread(body.id);
    const path = relPath(body.path);
    const text = typeof body.text === "string" ? body.text : "";
    if (text.length > 2_000_000) throw new HttpError(400, "The file is too large to save (at most 2,000,000 characters).");
    const existing = EDITS.has(path) || TREE_FILES.includes(path);
    if (!existing && !body.create) throw new HttpError(404, "File not found.");
    // refuse non-text existing files
    if (existing && !EDITS.has(path)) {
      const cur = fileContent(path);
      if (cur.kind !== "text") throw new HttpError(400, "This file is not editable here (it is binary or an image).");
      if (cur.truncated) throw new HttpError(400, "This file was only partly loaded, so it cannot be saved.");
    }
    await wait(180);
    const current = fileMtime(path);
    if (body.baseMtime !== undefined && body.baseMtime !== null) {
      if (Number(body.baseMtime) !== current || /conflict/i.test(text)) {
        if (/conflict/i.test(text)) MTIMES.set(path, current + 1000); // move it on so a reload differs
        throw new HttpError(409, "The file changed on disk since you opened it.");
      }
    }
    const mtime = Math.max(current + 1000, now());
    MTIMES.set(path, mtime);
    EDITS.set(path, { text, mtime });
    if (!TREE_FILES.includes(path)) TREE_FILES.push(path); // a created file now shows in the tree
    return { ok: true, mtime, size: Buffer.byteLength(text) };
  },
  "GET /api/open/apps": () => ({ apps: [
    { id: "vscode", name: "Visual Studio Code" },
    { id: "cursor", name: "Cursor" },
    { id: "zed", name: "Zed" },
    { id: "finder", name: "Finder" },
  ] }),
  "POST /api/open": (_q, body) => {
    thread(body.id);
    const apps = { vscode: "Visual Studio Code", cursor: "Cursor", zed: "Zed", finder: "Finder" };
    if (!apps[body.app]) throw new HttpError(400, `Unknown app: ${body.app}`);
    if (body.app === "cursor") throw new HttpError(400, "Cursor is not installed."); // one not installed, to exercise the error
    if (body.path !== undefined) relPath(body.path);
    return { ok: true };
  },
  "GET /api/scripts": (q) => {
    const sess = thread(q.get("id"));
    // a package.json lives in a git repo here; the home/notes folder has none
    if (!sess.git || !sess.git.isRepo) return { runner: null, scripts: [] };
    return { runner: "bun", scripts: [
      { name: "build", command: "bun build src/index.ts --outdir dist" },
      { name: "test", command: "bun test" },
      { name: "dev", command: "node scripts/preview-web.mjs" },
      { name: "lint", command: "eslint ." },
    ] };
  },
  "GET /api/git/branches": (q) => branchesFor(thread(q.get("id"))),
  "POST /api/git/switch": async (_q, body) => {
    const sess = thread(body.id);
    if (!sess.git || !sess.git.isRepo) throw new HttpError(400, "Not a git repository");
    if (sess.thread && sess.thread.state.activeTurn) throw new HttpError(400, "Stop the agent before switching branches.");
    const branch = String(body.branch || "").trim();
    if (!branch || /[~^:\s\\?*[]|\.\.|^[-/]|[/.]$|@\{/.test(branch)) throw new HttpError(400, `"${branch}" is not a valid branch name.`);
    await wait(500);
    if (/locked/i.test(branch)) return { ok: false, message: `fatal: '${branch}' is already checked out at another worktree.` };
    if (!body.create && /missing/i.test(branch)) return { ok: false, message: `error: pathspec '${branch}' did not match any file(s) known to git.` };
    sess.git.branch = branch;
    return { ok: true, message: body.create ? `Switched to a new branch '${branch}'` : `Switched to branch '${branch}'` };
  },
  "POST /api/flag": (_q, body) => {
    const sess = need(body.id);
    if (body.pinned !== undefined) sess.meta.pinned = !!body.pinned;
    if (body.archived !== undefined) sess.meta.archived = !!body.archived;
    return { ok: true };
  },
  "GET /api/git/log": (q) => {
    const sess = thread(q.get("id"));
    if (!sess.git || !sess.git.isRepo) return { commits: [] };
    const limit = Math.max(1, Math.min(300, Number(q.get("limit")) || 60));
    const s = (q.get("q") || "").trim().toLowerCase();
    let list = logFor(sess);
    if (s) list = list.filter((c) => (c.subject + " " + c.author + " " + c.sha).toLowerCase().includes(s));
    return { commits: list.slice(0, limit) };
  },
  "GET /api/git/pr": (q) => prDetails(thread(q.get("id"))),
  "POST /api/git/pr/merge": async (_q, body) => {
    const sess = thread(body.id);
    const d = prDetails(sess);
    if (!d.pr) throw new HttpError(400, d.reason);
    const method = body.method === undefined ? "squash" : body.method;
    if (!["merge", "squash", "rebase"].includes(method)) throw new HttpError(400, "method must be merge, squash or rebase");
    await wait(900);
    if (d.pr.state !== "open") return { ok: false, message: `Pull request #${d.pr.number} is already ${d.pr.state}.` };
    const failing = d.pr.checks.filter((c) => c.status === "fail");
    if (failing.length) return { ok: false, message: `Pull request #${d.pr.number} was not merged: the required check "${failing[0].name}" is failing.` };
    sess.git.pr.state = "merged";
    return { ok: true, message: `Merged pull request #${d.pr.number} into ${d.pr.base} (${method}). The branch was kept.` };
  },
  "GET /api/checkpoints": (q) => ({ checkpoints: checkpointList(thread(q.get("id"))) }), // empty outside a repository
  "POST /api/checkpoints/restore": async (_q, body) => {
    const sess = thread(body.id);
    const cp = (sess.checkpoints || []).find((c) => c.id === body.checkpointId);
    if (!sess.git || !sess.git.isRepo) return { ok: false, message: "This folder is not a git repository.", restored: 0, removed: 0 };
    if (!cp) return { ok: false, message: "That checkpoint no longer exists.", restored: 0, removed: 0 };
    if (sess.thread && sess.thread.state.activeTurn) return { ok: false, message: "Stop the agent before restoring.", restored: 0, removed: 0 };
    await wait(600);
    sess.cpSeq = (sess.cpSeq || 1) + 1;
    sess.checkpoints.unshift({ id: String(sess.cpSeq), turn: cp.turn, ts: now(), label: `Before restoring checkpoint ${cp.id}`, files: 0 });
    const files = sess.git.files, removed = files.filter((f) => f.status === "untracked" || f.status === "added").length, restored = files.length - removed;
    sess.git.files = [];
    sess.git.diffs = {};
    if (!restored && !removed) return { ok: true, message: "Nothing to restore: the files already match this checkpoint.", restored: 0, removed: 0 };
    return { ok: true, message: `Restored ${restored} ${restored === 1 ? "file" : "files"} and removed ${removed} created since. The state before the restore was saved as a checkpoint.`, restored, removed };
  },
  "POST /api/terminal": (_q, body) => {
    const owner = thread(body.id);
    for (const x of S.values()) if (x.meta.attachedTo === body.id && x.meta.status === "running") return metaOf(x);
    const t = makeSession({ agent: "bash", cwd: owner.meta.cwd, name: "terminal" });
    t.meta.attachedTo = body.id;
    return metaOf(t);
  },
  "POST /api/resize": (_q, body) => {
    const sess = need(body.id);
    if (sess.meta.transport !== "pty") throw new HttpError(400, "Not a terminal session");
    const cols = Number(body.cols), rows = Number(body.rows);
    if (!Number.isInteger(cols) || cols < 20 || cols > 400) throw new HttpError(400, "cols must be between 20 and 400");
    if (!Number.isInteger(rows) || rows < 5 || rows > 200) throw new HttpError(400, "rows must be between 5 and 200");
    Object.assign(sess.meta, { cols, rows });
    return { ok: true };
  },
  "GET /api/settings": () => SETTINGS,
  "POST /api/settings": async (_q, body) => {
    await wait(150);
    return mergeSettings(body && typeof body === "object" ? body : {});
  },
  "POST /api/presence": (_q, body) => {
    if (typeof body.visible !== "boolean") throw new HttpError(400, "visible must be true or false");
    PRESENCE.set(String(body.page || ""), { visible: body.visible, id: body.id, until: now() + 20000 });
    return { ok: true };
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
    if (req.method === "GET" && url.pathname.startsWith("/vendor/")) return serveVendor(res, url.pathname);
    if (req.method === "GET" && url.pathname === "/api/pty/stream") return serveStream(req, res, url.searchParams);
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
