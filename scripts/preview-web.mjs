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
  return { rev: 0, items: [], state: { activeTurn: false, configOptions: configFor(agent), usage: { used: 0, size: 200000 }, queued: [], commands: [] } };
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
function enqueue(sess, text) {
  const q = sess.thread.state.queued;
  if (q.length >= 20) throw new HttpError(409, "The queue is full");
  q.push({ id: uid("q"), text });
  sess.thread.rev++;
}
/** Send the oldest queued message when nothing is running. */
function drain(sess) {
  const t = sess.thread;
  if (sess.meta.status !== "running" || t.state.activeTurn || !t.state.queued.length) return;
  const next = t.state.queued.shift();
  t.rev++;
  startTurn(sess, next.text);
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
  if (!s) throw new HttpError(404, `No session ${id}`);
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
      setTimeout(() => {
        if (sess.meta.status !== "starting") return;
        sess.meta.status = "running";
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
      for (const f of body.files) if (!FILES.includes(f)) throw new HttpError(400, `File not found: ${f}`);
    }
    const m = sess.meta;
    if (m.status === "exited") {
      if (!m.resumable) throw new HttpError(400, "This session has ended");
      enqueue(sess, body.text); // sent once the agent is back
      wake(sess);
      return { ok: true, queued: true };
    }
    if (m.status === "starting" || sess.thread.state.activeTurn || sess.thread.state.queued.length) {
      // behind whatever is already waiting (a queue kept after a failed turn goes first)
      enqueue(sess, body.text);
      drain(sess);
      return { ok: true, queued: true };
    }
    startTurn(sess, body.text);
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
    S.delete(body.id);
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
    const hits = FILES.filter((p) => p.toLowerCase().includes(s));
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
    const prompt = `\x1b[32m${os.userInfo().username}\x1b[0m \x1b[34m${sess.meta.cwd.replace(HOME, "~")}\x1b[0m % `;
    sess.screen += `${body.data}\r\nzsh: preview server, nothing was run: ${body.data}\r\n${prompt}`;
    if (sess.chat) sess.chat.push({ kind: "user", text: String(body.data) }, { kind: "assistant", text: "The preview server does not run anything, but your message arrived." });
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
