# podyum: structured agent sessions (ACP) — contract

This file is the single source for the shapes shared by the daemon, the local
web server and the web GUI. If code and this file disagree, fix the code or
change this file in the same commit.

## Why

A PTY gives a terminal screen. The Agent Client Protocol (ACP) gives messages,
tool calls, permission requests, plans and model lists as data. podyum mirrors
Troupe's design: one ACP client in the daemon, agents launched as stdio
subprocesses. PTY sessions stay for shells, the TUI and `podyum attach`.

## Transports

`SpawnOptions.transport?: "pty" | "acp"`. Default is `"pty"` (CLI and TUI are
unchanged). The web GUI sends `"acp"` for agents whose catalog entry has an ACP
launch command.

## Agent catalog

`AgentInfo = { id, name, transport: "acp" | "pty", available: boolean, reason?: string }`

| id | transport | launch |
|---|---|---|
| `claude` | acp | `@agentclientprotocol/claude-agent-acp` (local `node_modules/.bin/claude-agent-acp` if installed, else `npx -y <pkg>@<pinned>`) |
| `codex` | acp | `@agentclientprotocol/codex-acp` (same resolution) |
| `opencode` | acp | `opencode acp` |
| `gemini` | acp | `gemini --acp` |
| `bash` | pty | the user's shell |

`available` is false with a short `reason` when the binary is missing (for
example "opencode is not installed"). Sign-in problems are not known until
launch; they surface as a session `error` (see below).

## Session metadata

`SessionMeta` (existing fields stay) gains:

```ts
transport: "pty" | "acp";
title?: string;          // agent-provided title, when it sends one
activeTurn?: boolean;    // acp: a prompt is running
error?: string;          // acp: why the session cannot continue (launch failed, not signed in, crashed)
```

For ACP sessions the existing fields are derived, so every current consumer
keeps working:

- `status`: `"starting"` until `session/new` returns, then `"running"`, `"exited"` when the agent process ends or the session is killed (`exitCode` 0 on kill, 1 on crash or launch failure).
- `agentState`: `"blocked"` while a permission request is unanswered, else `"working"` while `activeTurn`, else `"idle"`.
- `command` / `args`: the launch command. `pid`: the agent process.

## Thread (the conversation)

The daemon keeps one ordered list of items per ACP session. Items are only
appended; an existing item changes in place. A session-wide counter `rev`
increases on every append or change, and each item carries the `rev` of its
last change. The GUI polls with the last `rev` it saw and merges by `id`.

```ts
type ThreadItem = { id: string; rev: number; ts: number } & (
  | { kind: "message"; role: "user" | "agent" | "thought"; text: string; streaming: boolean }
  | { kind: "tool"; title: string; toolKind: string;            // ACP ToolKind: read|edit|delete|move|search|execute|think|fetch|switch_mode|other
      status: "pending" | "in_progress" | "completed" | "failed";
      detail: string;                                           // one line: first location path, or the command, else ""
      content: ToolContent[];
      diffStat?: { added: number; removed: number } }
  | { kind: "plan"; entries: { content: string; status: "pending" | "in_progress" | "completed"; priority?: string }[] }
  | { kind: "permission"; title: string; toolId?: string;       // item id of the tool this is about
      options: { optionId: string; name: string; kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string }[];
      resolved?: string }                                       // chosen optionId, or "cancelled"
  | { kind: "notice"; level: "info" | "error"; text: string }
);

type ToolContent =
  | { type: "text"; text: string }                               // capped at 20,000 chars, ends with "…" when cut
  | { type: "diff"; path: string; oldText: string; newText: string };  // each side capped at 100,000 chars

type ThreadState = {
  activeTurn: boolean;
  configOptions: ConfigOption[];                                 // select options only
  usage?: { used: number; size: number };
  error?: string;
};
type ConfigOption = { id: string; name: string; category?: string;   // "model" | "mode" | "thought_level" | ...
  currentValue: string; options: { value: string; name: string; description?: string }[] };

type ThreadResponse = { rev: number; items: ThreadItem[]; state: ThreadState };
```

Rules:

- Item ids: tool items use the ACP `toolCallId`; message items use the ACP `messageId` when present, else a generated id. Consecutive chunks of the same role with no `messageId` extend the current message of that role until another item kind or role arrives.
- `streaming` is true while chunks may still arrive; it turns false when the turn ends or another message starts.
- The user's prompt is appended as a `message` with role `user` when it is sent (agents do not always echo it).
- A legacy mode list (`modes`) is exposed as a `ConfigOption` with `id: "mode"`, `category: "mode"`, unless the agent already sends a config option in that category.
- When a turn ends with a stop reason other than `end_turn`, append a `notice` (`cancelled` → info "Stopped."; `refusal`, `max_tokens`, `max_turn_requests` → error with a plain sentence).
- When a turn is cancelled or the session closes, every unanswered permission becomes `resolved: "cancelled"`.

## Daemon requests (unix socket, NDJSON)

Added to `Request` in `protocol.ts`:

```ts
| { id; type: "agents" }                                           // → AgentInfo[]
| { id; type: "thread"; sessionId; since?: number }                // → ThreadResponse (items with rev > since; all when since is 0/absent)
| { id; type: "prompt"; sessionId; text: string }                  // starts a turn; resolves when accepted, not when the turn ends
| { id; type: "cancel"; sessionId }
| { id; type: "permission"; sessionId; requestId: string; optionId: string | null }   // requestId = the permission item's id; null = cancel
| { id; type: "setConfig"; sessionId; configId: string; value: string }
```

`SpawnOptions` gains `transport` (above) and `prompt?: string` (first message;
for ACP it is sent as soon as the session is ready). `kill` works for both
transports. `thread`, `prompt`, `cancel`, `permission` and `setConfig` on a PTY
session fail with "Not a structured session". A prompt while a turn is running
fails with "A turn is already running".

## HTTP (local web server, 127.0.0.1 only)

Errors are `{ "error": string }` with a 4xx/5xx status. The message is written
for the user and may be shown as is.

| Method + path | Body / query | Response |
|---|---|---|
| POST `/api/skills/install` | `{ source, target?: "claude" \| "shared" }` — `source` is `owner/repo`, an https git or GitHub URL (optionally `/tree/<branch>/<folder>`), or a local folder | `{ installed: { name, path }[], skipped: { name, reason }[] }`; existing skills are never overwritten |
| GET `/api/agents` | | `AgentInfo[]` |
| GET `/api/fonts` | | `{ fonts: { family, mono }[] }` — font families installed on this machine |
| GET `/api/skills` | | `{ skills: { name, description, source, plugin?, path }[] }` — SKILL.md files in the agents' user-level folders |
| GET `/api/list` | | `SessionMeta[]` |
| POST `/api/spawn` | `{ agent, cwd?, name?, prompt?, worktree?: boolean }` | `SessionMeta` |
| GET `/api/thread` | `id`, `since` | `ThreadResponse` |
| POST `/api/prompt` | `{ id, text }` | `{ ok: true }` |
| POST `/api/cancel` | `{ id }` | `{ ok: true }` |
| POST `/api/permission` | `{ id, requestId, optionId \| null }` | `{ ok: true }` |
| POST `/api/config` | `{ id, configId, value }` | `{ ok: true }` |
| POST `/api/kill` | `{ id }` | `{ ok: true }` |
| GET `/api/screen`, POST `/api/send`, GET `/api/messages` | unchanged | PTY sessions only |
| GET `/api/git/status` | `id` | `GitStatus` |
| GET `/api/git/diff` | `id`, `path` | `{ diff: string, truncated: boolean }` |
| POST `/api/git/action` | `{ id, action, message? }` | `GitActionResult` |

`/api/spawn`: the server picks `transport` from the catalog, expands a leading
`~` in `cwd`, and rejects a folder that does not exist. With `worktree: true`
it creates a worktree and branch first (same helper the CLI uses) and fails
with a clear message when `cwd` is not inside a git repository.

### Git

All git routes act on the session's working folder (`meta.git.worktree` when
present, else `meta.cwd`).

```ts
type GitStatus = {
  isRepo: boolean;
  branch?: string;
  base?: string;                    // meta.git.base when the session has a worktree
  hasUpstream?: boolean; ahead?: number; behind?: number;
  files: { path: string; status: "modified" | "added" | "deleted" | "renamed" | "untracked"; added: number; removed: number }[];
  added: number; removed: number;   // totals over files
  pr?: { url: string; number: number; state: string } | null;   // from `gh`, null when none or gh is unavailable
};

type GitAction = "commit" | "push" | "commit_push" | "create_pr" | "commit_push_pr";
type GitActionResult = {
  ok: boolean;                      // false when any step failed; later steps are not run
  steps: { step: "commit" | "push" | "pr"; ok: boolean; message: string }[];   // message: what happened, for the user
  prUrl?: string;
};
```

- `files` lists uncommitted changes against `HEAD`, including untracked files (counted as all-added lines; binary files count 0). Paths are relative to the repository root, and the list covers the whole repository even when the working folder is a subfolder.
- `branch` is absent when `HEAD` is detached. A renamed file is listed under its new path only.
- `diff` is the unified diff of one path against `HEAD` (untracked: against nothing). Capped at 400,000 chars; `truncated` says so. `path` is one of the paths from `files`; anything that leaves the repository (or points into `.git`) is refused.
- `commit` stages everything in the repository and commits with `message`. With changes present and no message the step fails with "Enter a commit message."; with nothing to commit it succeeds with "Nothing to commit".
- `push` sets the upstream on first push (remote `origin`).
- `pr` uses the `gh` CLI and returns its URL; if an open PR already exists for the branch, that URL is returned and the step succeeds. `create_pr` runs only this step and fails when the branch has not been pushed — use `commit_push_pr` to do all three.
- The PR lookup in `status` is cached for a minute per branch and dropped after any action.
- Actions on one repository run one at a time.

## Who may call the server

Only this server's own page: the `Host` must be a local name and, when the
browser sends an `Origin`, it must be the same local host and port. Anything
else gets 403. The server can start agents and run git, so another website (or
another app on localhost) must not be able to reach it.

## PTY sessions and `prompt`

A terminal has no "ready" signal. For a PTY session `prompt` is typed followed
by Enter once the program has printed something, or after three seconds.

## Not in this round

Session persistence across daemon restarts (`session/load` / `resume`), ACP
terminals (`terminal/*`), elicitation, in-app sign-in, and message-body search.

---

# Round 2: persistence, queue, commands, files, search

Everything above still holds unless a line here changes it. "Not in this
round" above no longer lists session persistence or message search.

## Threads survive a daemon restart

- The daemon keeps every ACP session on disk under `<state dir>/threads/`: an index plus one file per session with its metadata, the agent's own session id, its thread items and state. Writes are debounced (about half a second after a change) and flushed when a turn ends, when the session ends and on shutdown. A file that cannot be read is skipped with a log line; it never stops the daemon.
- On start the daemon loads them. A loaded session is **dormant**: no agent process, `status: "exited"`, and `resumable: true` in its `SessionMeta`. Its thread can be read as usual.
- `SessionMeta` gains `resumable?: boolean`. It is true for an ACP session whose agent is not running but can be started again: dormant after a restart, ended by `kill`, or crashed. It is false or absent while the agent runs, for PTY sessions, and for a session whose agent could never be launched.
- Sending `prompt` to a resumable session wakes it: the daemon starts the agent again, restores the conversation, then sends the prompt (the same way a first prompt waits for `session/new`). The request resolves once this has begun. While it wakes, `status` is `"starting"`.
- Restoring uses what the agent offers, in this order: `session/resume` (no replay), else `session/load` (the agent replays its history; the daemon must not add those replayed updates to the thread a second time), else a fresh `session/new` plus an info notice: "<agent> could not restore its memory of this thread. It continues from here without the earlier messages." If resume or load fails, fall back to the next option the same way.
- Tools left `pending` / `in_progress` and unanswered permissions from before the restart are settled as they are on a turn end (failed / cancelled). `activeTurn` is false after loading.
- PTY sessions are not persisted.

New request `{ type: "resume"; sessionId }` wakes a resumable session without sending anything. New request `{ type: "remove"; sessionId }` ends the session if it runs and deletes it for good, including its file (works for PTY sessions too; they just disappear). New request `{ type: "rename"; sessionId; name: string }` sets `name` (1–120 chars after trimming). After a rename the session's `title` is no longer sent: the name the user gave wins over the title the agent suggests, also after a restart.

## Queue

`prompt` while a turn is running no longer fails: the message is queued and sent when the turn ends. `ThreadState` gains

```ts
queued: { id: string; text: string }[];   // oldest first
```

- The `prompt` request resolves with `{ queued: boolean }`.
- When a turn ends normally the next queued message is sent at once. When the user cancels (`cancel`), the queue is cleared: stop means stop. When a turn fails or the session ends, the queue is kept; it is sent after the next successful wake or dropped by the user.
- New request `{ type: "unqueue"; sessionId; queueId }` removes one queued message.
- At most 20 queued messages; more fails with "The queue is full".
- Changes to the queue bump `rev` (the GUI must see them through the normal poll).

## Slash commands

`ThreadState` gains

```ts
commands: { name: string; description?: string; hint?: string }[];   // from the agent's available_commands_update, at most 300
```

A command is sent as an ordinary prompt whose text starts with `/name`.

## Files in a prompt

- `prompt` gains `files?: string[]`: paths relative to the session's working folder. Each must resolve inside that folder and exist; otherwise the request fails with a message naming the path. Each is sent to the agent as an ACP `resource_link` block (`file://` URI, `name` = the relative path) after the text block. At most 20.
- The user message item stores the text as typed; file names the user picked are expected to appear in the text as `@path`.

## HTTP additions

| Method + path | Body / query | Response |
|---|---|---|
| POST `/api/prompt` | `{ id, text, files? }` | `{ ok: true, queued: boolean }` |
| POST `/api/unqueue` | `{ id, queueId }` | `{ ok: true }` |
| POST `/api/resume` | `{ id }` | `{ ok: true }` |
| POST `/api/remove` | `{ id }` | `{ ok: true }` |
| POST `/api/rename` | `{ id, name }` | `{ ok: true }` |
| GET `/api/files` | `id`, `q` | `{ files: string[] }` |
| GET `/api/search` | `q` | `{ matches: SearchMatch[] }` |

- `/api/files`: up to 50 paths in the session's working folder matching `q` (case-insensitive; a match in the file name ranks above a match in the folder part; shorter paths first; empty `q` returns the first 50). In a git repository the candidates are tracked plus untracked-not-ignored files; elsewhere a walk that skips `.git`, `node_modules` and hidden folders, stops at 20,000 files. The candidate list is cached per folder for a few seconds.
- `/api/search`: case-insensitive substring search over the message items (user and agent, not thoughts) of every ACP thread, dormant ones included. `q` must be 2–200 chars after trimming, else `{ matches: [] }`. Newest threads first, at most 50 matches, at most 3 per thread.

```ts
type SearchMatch = { id: string;           // session id
  itemId: string; role: "user" | "agent";
  snippet: string };                        // about 160 chars around the first hit, single line
```

## Sign-in check

The catalog entry for `claude` is `available: false` with reason "Not signed in. Run `claude auth login` in a terminal." when the `claude` CLI reports that it is signed out. The check must be quick and cached (about a minute); if the CLI is missing, slow, or does not understand the check, the agent stays available and a real launch decides.

---

# Round 3: workspace, terminal, attachments, settings, checkpoints

Everything above still holds unless a line here changes it. All paths in
requests are relative to the session's working folder (`meta.git.worktree`
when present, else `meta.cwd`), must stay inside it (symlinks included), and
are refused with a 400 and a readable message otherwise.

## Workspace routes (files, history, pull request, checkpoints)

These live in one module that exports

```ts
export async function handleWorkspaceRoute(method: string, pathname: string, query: URLSearchParams,
  body: unknown, meta: SessionMeta | undefined): Promise<{ status: number; data: unknown } | null>
```

It returns `null` for a path it does not own, 404 "Thread not found." when
`meta` is undefined, 405 for a wrong method. `web.ts` calls it for paths
starting with `/api/fs/`, `/api/git/log`, `/api/git/pr`, `/api/checkpoints`.

| Method + path | Body / query | Response |
|---|---|---|
| GET `/api/fs/tree` | `id`, `path?` (folder, default the root) | `{ entries: TreeEntry[], truncated: boolean }` |
| GET `/api/fs/file` | `id`, `path` | `FileContent` |
| GET `/api/git/log` | `id`, `limit?` (default 60, max 300), `q?` | `{ commits: Commit[] }` |
| GET `/api/git/pr` | `id` | `PrDetails \| { pr: null, reason?: string }` |
| POST `/api/git/pr/merge` | `{ id, method?: "merge" \| "squash" \| "rebase" }` | `{ ok: boolean, message: string }` |
| GET `/api/checkpoints` | `id` | `{ checkpoints: Checkpoint[] }` |
| POST `/api/checkpoints/restore` | `{ id, checkpointId }` | `{ ok: boolean, message: string, restored: number, removed: number }` |

```ts
type TreeEntry = { name: string; path: string; kind: "dir" | "file"; ignored?: boolean };
// one folder level; folders first, then files, each sorted by name ignoring case;
// `.git` is never listed; `ignored` marks git-ignored entries (node_modules, build output) so the GUI can dim them;
// at most 2,000 entries per folder, `truncated` says when cut.

type FileContent =
  | { kind: "text"; path: string; text: string; size: number; truncated: boolean }   // text capped at 400,000 chars
  | { kind: "image"; path: string; mime: string; dataUrl: string; size: number }      // png/jpeg/gif/webp up to 5 MB (not svg)
  | { kind: "binary"; path: string; size: number }                                   // anything else, or too large
  ;

type Commit = { sha: string; short: string; subject: string; author: string; ts: number;   // ms
  refs: string[] };                                                                        // e.g. ["HEAD", "main", "origin/main", "tag: v1"]
// newest first, the current branch's history; `q` filters subject/author/sha, case-insensitive.

type PrDetails = { pr: { number: number; url: string; title: string; state: string; draft: boolean;
    base: string; head: string; mergeable?: string;
    checks: { name: string; status: "pass" | "fail" | "pending" | "skipped"; url?: string }[] } };
// from the `gh` CLI; `{ pr: null, reason }` when there is none, the repo has no remote, or gh is missing/not signed in.

type Checkpoint = { id: string; turn: number; ts: number; label: string;   // label: start of the user message of that turn
  files: number };                                                          // files that differ between this checkpoint and now
```

- `merge` uses `gh pr merge` with the given method (default `"squash"`), never with `--admin`, and never deletes the branch. Its `message` is for the user.
- **Checkpoints** exist only in a git repository. One is taken at the start of every turn of an ACP session, before the prompt is sent: a snapshot of the whole working tree (tracked and untracked-not-ignored files) stored as a git commit object under `refs/podyum/checkpoints/<session id>/<n>`. Taking one must not touch the user's index, stash, branches or working tree, and must not take longer than a few seconds on a normal repository; if it fails or times out the turn still starts.
- The module exports `takeCheckpoint(cwd: string, sessionId: string, turn: number, label: string): Promise<void>` (never throws) for the session code to call, and `dropCheckpoints(cwd, sessionId)` used when a thread is removed.
- **Restore** puts the working tree back to the snapshot: files are rewritten to their content at the checkpoint, and files created since (not ignored) are removed. It leaves the index/branch/commits alone, never touches ignored files, and refuses while a turn is running ("Stop the agent before restoring."). Before it changes anything it takes a new checkpoint of the current state (so a restore can itself be undone); `restored` / `removed` count the files it wrote and deleted. At most 50 checkpoints per session are kept (oldest dropped).

## Terminal for a thread

- `SpawnOptions` gains `attachedTo?: string` (a session id). A PTY session with it is a helper terminal of that thread: it starts in that thread's working folder, does not appear as a thread of its own (`SessionMeta.attachedTo` is set and clients list it under its thread), sends no exit notice to anyone, and is ended when its thread is removed.
- POST `/api/terminal` `{ id }` → `SessionMeta` of the thread's terminal: the running one when it exists, else a new shell. GET `/api/screen`, POST `/api/send` and POST `/api/kill` work on it as on any PTY session. POST `/api/resize` `{ id, cols, rows }` resizes a PTY session (cols 20–400, rows 5–200).

## Attachments

- `ThreadState` gains `prompt: { image: boolean }` — what the agent accepts (from its `promptCapabilities`; false until known).
- `prompt` (request and POST `/api/prompt`) gains `images?: { mime: string; data: string }[]` (base64, no data-URL prefix): at most 6, each at most 5 MB decoded, mime one of `image/png`, `image/jpeg`, `image/gif`, `image/webp`. They are sent as ACP `image` blocks after the text. When the agent does not accept images the request fails with "<agent> does not accept images." and nothing is sent.
- The user message item gains `images?: number` (how many were attached) so the thread can show that there were some; the image data is not stored in the thread or on disk. A queued message keeps its images in memory only (lost on restart, with the text kept).
- The request body cap of the web server is raised to fit this (40 MB).

## Settings and MCP servers

One file `<state dir>/settings.json`, written atomically, readable only by the user.

```ts
type Settings = {
  defaultAgent?: string;                 // preselected in the launcher
  textSize: "small" | "normal" | "large";            // default "normal"
  theme: "dark" | "light";                           // default "dark"
  accent?: string;                                   // "#rrggbb" accent colour; absent = default blue
  notify: { needsYou: boolean; done: boolean };      // defaults true / true
  mcpServers: McpServer[];
  ui?: {                                             // GUI preferences, merged key by key; null resets a key
    statusBar?: "slate" | "neutral";                 // default "slate"
    bubble?: "accent" | "neutral";                   // default "accent"
    chatWidth?: "narrow" | "normal" | "wide";        // default "normal"
    termFontSize?: number;                           // 10..18 in half steps, default 12.5
    sendKey?: "enter" | "mod-enter";                 // default "enter"
    font?: "inter" | "satoshi" | "system" | "mono" | "custom";   // interface typeface, default "inter"
    fontName?: string;                               // installed family used when font is "custom"
    monoFont?: "paper" | "system" | "jetbrains" | "custom"; // code + terminal typeface, default "paper"
    monoFontName?: string;                           // installed family used when monoFont is "custom"
  };
};
type McpServer = { id: string; name: string; enabled: boolean;
  command: string; args: string[]; env: Record<string, string> };   // stdio servers only
```

- GET `/api/settings` → `Settings`. POST `/api/settings` with a partial `Settings` merges, validates (unknown keys ignored, bad values rejected with a 400 naming the field) and returns the new `Settings`. `mcpServers` is replaced as a whole when present (at most 30; `name` 1–60 chars, unique; `command` non-empty; `id` generated when absent).
- Enabled MCP servers are passed to the agent in `mcpServers` when a session starts or is woken (stdio shape of ACP: `{ name, command, args, env: [{name, value}] }`; a relative `command` is resolved through PATH to an absolute path first, and a server whose command cannot be found is skipped with an info notice in the thread). A change applies to sessions started or woken after it.
- `env` values are stored as written, in plain text. The GUI must say so next to the field.

## Notifications

The daemon tells the user when a thread needs them or finished while they were not looking.

- POST `/api/presence` `{ visible: boolean, id?: string }` — a page reports whether it is in front and which thread it shows; a report is valid for 20 seconds.
- When an ACP session starts waiting for a permission, or a turn that ran for 10 seconds or more ends, and no page has reported `visible: true` for that thread within its validity, the daemon shows one system notification (macOS: `osascript`'s `display notification`; other systems: `notify-send` when present; never a shell string, text passed as arguments and truncated to 200 chars). Title: the thread's name. Text: "Needs you: <tool title>" or "Finished".
- Controlled by `settings.notify`; never more than one notification per thread per 5 seconds; a failure to notify is ignored.

## Round 3: what the implementation adds to the lines above

- Daemon requests: `{ type: "terminal"; sessionId }` → `SessionMeta`; `{ type: "getSettings" }` → `Settings`; `{ type: "setSettings"; settings }` → `Settings`; `{ type: "presence"; visible; sessionId?; page? }`. The daemon owns `settings.json`; the web server only passes these on. `prompt` gains `images`.
- `POST /api/presence` also takes an optional `page` (any string a page picks once, at most 80 chars). Reports are kept per page, so a second window in the background does not undo the report of the one in front. Without it all reports count as one page.
- `ThreadState.queued[]` entries gain `images?: number` while images wait with the message.
- `ThreadState.prompt.image` is remembered for a dormant thread (the last value the agent gave), so images can be attached to the message that wakes it. If the woken agent no longer takes images, the message goes out without them and an info notice says so.
- An image whose first bytes are not the stated type is refused like a wrong type.
- The images of one message may be at most 20 MB together (decoded), on top of 5 MB each: "The images are too large together (at most 20 MB in one message)." The ACP SDK refuses a single message above 32 MiB and the agent process ends when it gets one, so six images of the full 5 MB cannot be delivered.
- The 40 MB body cap applies to `POST /api/prompt` only; every other route keeps 2 MB (413 "The request is too large" above either). On that route the text is limited to 1,000,000 characters ("The message is too long (at most 1,000,000 characters).").
- `settings.defaultAgent` is cleared with `null` or `""`. An MCP server's `enabled` defaults to true, `args` to `[]`, `env` to `{}`.
- A "Finished" notification is shown when a turn of 10 seconds or more ends for any reason except the user's stop, and only when no queued message starts right after it.
- The range check of `/api/resize` is done by the web server; the daemon's `resize` request (used by `podyum attach`) takes any size.
- Environment, for tests: `PODYUM_NOTIFY_LOG=<file>` appends each notification to the file as a JSON line instead of showing it; `PODYUM_NOTIFY=off` (or `NODE_ENV=test`) shows none; `PODYUM_NOTIFY_MIN_TURN_MS` replaces the 10 seconds.

## Folder picker

GET `/api/browse` — query `path?` (absolute, or starting with `~`; default the home folder), `hidden?` (`1` to include folders whose name starts with a dot).

```ts
type BrowseResult = { path: string;            // the folder listed, absolute, symlinks resolved
  parent: string | null;                       // null at the top of the disk
  home: string; repo: boolean;                 // repo: the listed folder is a git repository
  entries: { name: string; path: string; repo: boolean }[];   // folders only, sorted by name ignoring case, at most 500
  truncated: boolean };
```

It lists folder names only, never files or their contents. Errors are 400 (not an absolute path, a file), 403 (not allowed to read it) or 404 (not found), each with a sentence for the user.

---

# Round 4: real terminal, editing, open in editor, branches, pins

Everything above still holds unless a line here changes it.

## Terminal stream (web server + daemon)

A PTY session can be shown by a real terminal emulator in the page.

- GET `/api/pty/stream?id=<pty session id>` → `text/event-stream`. Events, each with a JSON `data:` line:
  - `screen` `{ "d": string }` — once, first: the session's current screen as escape sequences that redraw it in an emulator of the session's size (what the existing `screen` request returns), plus `{ "cols", "rows" }` in the same object.
  - `data` `{ "d": string }` — raw output as it arrives, in order, nothing dropped between `screen` and the first `data`.
  - `exit` `{ "code": number }` — the process ended; the server then closes the stream.
  - a comment line (`: ping`) at least every 15 seconds.
  Errors before the stream starts are normal JSON errors (404 unknown session, 400 "Not a terminal session"). The stream ends when the client disconnects; the server must then release everything it held for it.
- Input stays POST `/api/send` `{ id, data, enter: false }` (raw bytes as text, including control characters and escape sequences); size stays POST `/api/resize`.
- GET `/vendor/xterm.js`, `/vendor/xterm.css`, `/vendor/addon-fit.js` — the browser builds of `@xterm/xterm` and `@xterm/addon-fit` from `node_modules`, served from a fixed table of three files (never a path taken from the request), with a long cache lifetime. 404 with a plain sentence when the package is not installed.

## Pins and archive

- `SessionMeta` gains `pinned?: boolean` and `archived?: boolean`.
- New request `{ type: "flag"; sessionId; pinned?: boolean; archived?: boolean }` and POST `/api/flag` `{ id, pinned?, archived? }` → `{ ok: true }`. Stored with the thread, so it survives a restart (ACP sessions); for a PTY session it lasts as long as the session.
- Archiving does not stop anything. Clients leave archived threads out of their lists and show them in an "Archived" place; a new message to an archived thread un-archives it.

## Workspace additions (same `handleWorkspaceRoute`, same path rules)

`web.ts` also sends paths starting with `/api/open`, `/api/scripts`, `/api/git/branches`, `/api/git/switch` to it.

| Method + path | Body / query | Response |
|---|---|---|
| POST `/api/fs/file` | `{ id, path, text, baseMtime?, create? }` | `{ ok: true, mtime: number, size: number }` |
| GET `/api/open/apps` | | `{ apps: { id: string; name: string }[] }` |
| POST `/api/open` | `{ id, app, path? }` | `{ ok: true }` |
| GET `/api/scripts` | `id` | `{ runner: string \| null, scripts: { name: string; command: string }[] }` |
| GET `/api/git/branches` | `id` | `Branches` |
| POST `/api/git/switch` | `{ id, branch, create? }` | `{ ok: boolean, message: string }` |

- **Saving a file.** `FileContent` of kind `text` gains `mtime: number` (ms). POST writes `text` (UTF-8, at most 2,000,000 chars) to an existing text file, atomically (temp file in the same folder, then rename, keeping the file's mode). With `baseMtime` set and the file's time different from it, nothing is written and the answer is 409 "The file changed on disk since you opened it." `create: true` allows a new file when its folder exists; without it a missing file is 404. Refused with a sentence: a path outside the folder or into `.git`, a folder, a file that is not text, a file truncated when it was read (larger than the read cap).
- **Open in another app.** `apps` lists what is installed, from: `vscode` (Visual Studio Code), `cursor` (Cursor), `zed` (Zed), `finder` (macOS: Finder; elsewhere the system file manager when one is known). POST opens the session's working folder, or `path` inside it, in that app (`finder` reveals it). Never a shell string; the app is chosen from the fixed table by `id`; an app that is not installed is 400 "<name> is not installed."
- **Scripts.** `scripts` are the `scripts` of the `package.json` in the working folder (none → empty list); `runner` is `bun`, `pnpm`, `yarn` or `npm` by lockfile (`npm` when there is a package.json and no lockfile; `null` without a package.json). The server only lists; the client runs `<runner> run <name>` in the thread's terminal.
- **Branches.**

```ts
type Branches = { isRepo: boolean; current?: string;                 // absent when detached
  branches: { name: string; current: boolean; upstream?: string; ahead?: number; behind?: number; lastCommit?: number }[];   // local, most recently committed first, at most 200
  worktrees: { path: string; branch?: string; main: boolean }[] };
```

  `switch` runs `git switch <branch>` (or `git switch -c <branch>` with `create`), never with force or discard; git's own refusal (uncommitted changes that would be overwritten, a branch checked out in another worktree) comes back as `ok: false` with its reason. Refused while a turn is running ("Stop the agent before switching branches."). A branch name is validated (`git check-ref-format --branch`) and can never be read as an option.

---

# Round 5: several terminals per thread

Everything above still holds. A thread may show more than one helper terminal
at once (the page lays them out as tabs).

- Daemon request `{ type: "terminalNew"; sessionId }` → `SessionMeta` of a **new** helper terminal, always a fresh shell even when one is already running. Ended terminals of the thread are swept first. (`terminal` is unchanged: the running one, else a new shell.)
- POST `/api/terminal/new` `{ id }` → `SessionMeta`. The existing `/api/terminal` still returns the thread's first/default terminal.
- A thread's terminals are the `SessionMeta` in `/api/list` with `attachedTo` equal to the thread id; the page lists them from there. Closing one is `/api/kill` (end it) or `/api/remove` (end and forget). All of a thread's terminals end when the thread is removed, as before.

## Roles, review and switching the agent

- `Settings.roles?: Role[]` (`{ id, name, agent, model?, instructions?, when? }`, at most 12). `id` is a lowercase slug made from `name` when absent, unique, never `auto` or `main`. `roles` is replaced as a whole when present. `Settings.team?: { review?: roleId, sendBack?: boolean, auto?: boolean }` is merged key by key; a `review` naming no role is dropped.
- `prompt` (request and POST `/api/prompt`) gains `role?: string`: a role id, `"auto"` (the role whose `when` words appear most in the message, else the thread's own agent) or `"main"`. A message starting with `@<role id> ` goes to that role whatever `role` says. A routed message starts a new ACP session of the role's agent in the thread's working folder; the answer is `{ ok: true, queued: false, routed: { role, sessionId } }`.
- A role's session has `SessionMeta.task = { of, kind: "delegate" | "review", role, ask?, result? }`: `of` is the thread, `ask` the message it got, `result` the agent's latest answer (at most 6,000 characters). Clients show it inside the thread `of`, not as a thread. Before its message the agent is given the role's instructions and the thread's last six messages; the thread items hold only the message. Its process is stopped after its first answer (a new message wakes it) and it is removed with its thread.
- When `team.review` is set, a turn of a thread that ended normally and changed files (tool diffs) starts a `review` session of that role. Unless `team.sendBack` is false, an answer that is not "No issues" is sent to the thread's agent as a message; the turn answering it is not reviewed again.
- `handoff` request `{ sessionId, agent }` and POST `/api/handoff` `{ id, agent }` → `SessionMeta` of a new thread with `task = { of, kind: "handoff" }`, same folder and git branch. The old thread is stopped and archived; the new agent receives the earlier conversation (last 30 messages) in front of the user's next message. Refused while a turn is running.
- GET `/api/usage` → `UsageReport` (`usage.ts`): tokens the Claude CLI used in the last 7 days, summed from the session logs under every `~/.claude*/projects` (by real path). `last5h`, `today`, `week`, `models[]`, `folders[]` (at most 12), `days[]` (7), each with `{ input, output, cacheWrite, cacheRead, messages }`. A message is counted once. Kept for two minutes; `partial` is true when the logs could not all be read within 20 seconds.
- `limits` request `{ refresh? }` and GET `/api/usage/limits[?refresh=1]` → `{ accounts: PlanUsage[] }`: for every Claude account in the catalog, `{ agent, name, detail?, plan?, limits: { label, used, resets? }[], error?, at }`. Each account is asked by a short-lived, unlisted session that sends `/usage` (answered by Claude Code locally, no model call); the limits are read from that answer. Kept for three minutes unless `refresh`.
- GET `/api/mcp/found` → `{ servers: FoundMcp[] }`: MCP servers configured in the agent CLIs (`~/.claude.json`, `~/.claude-*/.claude.json`, `~/.gemini/settings.json`, `~/.config/opencode/opencode.json`, `~/.codex/config.toml`), as `{ key, name, source, kind: "stdio" | "remote", command?, args?, url? }`. Env values and headers are never returned. POST `/api/mcp/import` `{ key }` adds a stdio one (with its env) to `Settings.mcpServers` and returns the new `Settings`; 409 when the name is taken, 404 when it is gone or remote.
- POST `/api/daemon/restart` → `{ ok: true }`: asks the daemon to save and exit, then starts the current code and answers once a daemon with another pid responds. A request the running daemon does not know answers 409 "The background service is older than this window. Restart it to use this."
- `Settings.claudeAccount?: string`: agent id of the only Claude account to use. Every other Claude entry of `GET /api/agents` then has `hidden: true` and `use: <that id>`, launching one starts the pinned account instead, and `limits` asks only the pinned one. Absent or naming no account: all accounts are offered.

## Conversations of the Claude CLI

- `GET /api/history/claude` → `{ conversations: ClaudeConversation[] }`, newest first, at most 80. Read from the Claude CLI's own logs (`~/.claude*/projects/<folder>/<session id>.jsonl`); a log is never changed. `ClaudeConversation = { sessionId, cwd, title, updatedAt, size, threadId? }`: `title` is the first user message cut to one line, `size` the log's bytes, `threadId` the thread that already holds the conversation.
- `POST /api/history/claude/import { sessionId }` → `SessionMeta` of a sleeping thread of agent `claude` in the conversation's folder. It shows the last 400 messages and tools of the log. Its agent session id is the Claude CLI's, so the first message wakes the agent with the whole conversation. Asking again for the same conversation answers with the same thread. Errors (400): no such conversation, or its folder is gone.

## Moving a thread to another folder

- `POST /api/handoff` also takes `cwd`: an absolute folder. When it is not the thread's own folder, the new thread works there, without the old thread's worktree, and its agent is told the conversation came from the old folder. `agent` may be the thread's own agent. Errors: `cwd` is not a folder; a turn is running.

## Forking a thread

- `POST /api/fork { id, model?, upTo? }` → `SessionMeta` of a new thread with the same agent and folder, named "<title> (fork)". It gets the conversation with the user's next message, like a handoff, but the first thread is neither stopped nor archived and the new one has no `task` link and no worktree of its own. Allowed while a turn runs. Error: the session is a role's. With `upTo`, a thread item id, the new thread gets only the items before that one, so the user can edit an earlier message and go on from there. Error: `upTo` is not in the thread.

## MCP servers per thread

- `Settings.browser` is `"off"`, `"auto"` (the default, left out of the file) or `"always"`. Podyum adds a Playwright MCP server named `browser` (id `podyum-browser`, screenshots in `~/.podyum/shots`) unless the user already has an enabled Playwright server. With `"auto"` a thread gets it once a message is about a website (a non-local link, or words like website, clone, research, screenshot); `SessionMeta.browserOn` reports it and it is stored with the thread. An idle running agent is restarted in the same conversation to pick it up.
- `GET /api/shot?name=` → an image from `~/.podyum/shots`, by file name only.
- `Settings.chrome` is true when agents also get `chrome-devtools-mcp --autoConnect` (id `podyum-chrome`) to drive the user's own Chrome.
- `Settings.prompts` is a list of saved prompts `{name, body}`, at most 50, names of lowercase letters, digits and dashes, bodies up to 8000 characters. A patch replaces the whole list. The GUI offers them in the composer under `/`.
- `Settings.fallback` is an agent id. When a turn ends on an error about a limit, quota or budget, the thread is handed off to that agent and the last user message is sent again.
- `Settings.titles` is `"ai"` (the default, left out of the file) or `"first"`. With `"ai"`, a thread with no title from its agent and no name gets one from `claude -p --model haiku` after its first reply; otherwise the first user message is the title.
- `Settings.notify.push` is an ntfy topic address. Every notification is also posted there. `POST /api/notify/test` sends a test.
- `POST /api/compare {agents: string[2..4], prompt, cwd?, plan?}` → `{group, sessions}`: one thread per agent, each in its own worktree, sharing `SessionMeta.group`. `SessionMeta.checks` is `"passed"` or `"failed"` after the last check run.
- `GET /api/queue` → `{running, tasks}`. `POST /api/queue/add {text, agent, cwd?, worktree?}`, `/remove {id}`, `/move {id, by: 1|-1}`, `/clear`, `/run {on}`. Tasks run one at a time; a task is done once its thread, checks, review and follow-ups have settled.
- `/api/usage` also reads Codex (`~/.codex/sessions`), Gemini CLI (`~/.gemini/tmp`) and OpenCode (`opencode.db`) logs and adds `agents`. Plan limits include Codex, from the rate limits in its latest session log.
- `POST /api/preview { port } | { url } | { path }` → `{ url, path }`: a local proxy for a dev server port or a web address (frame-blocking headers removed), or a static server for a local folder or file. Refused from the phone.
- `POST /api/thread/mcp { id, off: string[] }` → `{ ok: true }`. `off` holds the ids of the user's MCP servers this thread goes without; it replaces the list. `SessionMeta.mcpOff` reports it and it is stored with the thread. An agent gets its servers when it starts: an idle running agent is stopped at once and the next message starts it again in the same conversation; during a turn the change waits for the next start and the thread says so.

## Automations

A prompt an agent is given on a schedule, in a new thread each time. Kept in `<state dir>/automations.json`; the daemon looks twice a minute.

- `Automation = { id, name, agent, cwd, prompt, schedule, enabled, createdAt, lastRunAt?, lastThreadId?, lastError? }`, `schedule = { kind: "interval", minutes }` (15 minutes to 7 days, counted from the last run) or `{ kind: "daily", at: "HH:MM" }` (local time, once a day; missed while the daemon was off, it runs when the daemon is back that day).
- `GET /api/automations` → `{ automations }`. `POST /api/automations` with an automation adds it (no `id`) or changes it (with `id`); run records are the daemon's and cannot be set. At most 20.
- `POST /api/automations/remove { id }` → `{ ok: true }`. `POST /api/automations/run { id }` → `SessionMeta` of the thread it started.
- A run starts nothing while the automation's last thread is still in a turn. A run that cannot start (folder gone, agent missing) records `lastError`.

## Pull request feedback and watching

- `GET /api/git/pr` also gives `pr.feedback`: comments and reviews with text (or that approve or ask for changes), oldest first, at most 30. `{ author, body, ts, kind: "comment" | "review", state? }`, `state` such as "approved", "changes requested". Line comments on the diff are not included.
- `POST /api/thread/watch { id, on }` → `{ ok: true }`. On: the thread's branch must have a pull request (400 with the reason otherwise); what is there already is not news. Every two minutes the daemon looks at each watched pull request of a thread that is not in a turn; a newly failing check or a new comment or review is sent to the thread's agent as a message. A pull request that is no longer open stops the watch. `SessionMeta.prWatch` is true while watching; it is stored with the thread.

## Phone access

The web server can also listen on the local network (port 4124, all interfaces) for a phone or another computer. That listener answers only a browser holding the key: the share link carries `?key=`, which is swapped for an HttpOnly, SameSite=Strict cookie and taken out of the address; a request with an Origin must come from the listener's own address. `/api/share*` is refused there. The key and the on/off switch are kept in `<state dir>/share.json` (mode 600); a new key ends every phone's access. It runs while the web server runs.

- `GET /api/share` (this machine only) → `{ on, live, port, error?, links: { label, url }[] }`. `live` is false when the port could not be opened (`error` says why). Links list Tailscale (100.64.0.0/10) first, then each local network address.
- `POST /api/share { on?, renew? }` → the same. `renew: true` makes a new key.
- `GET /api/share/qr?url=<one of the links>` → PNG QR code of that link, drawn by macOS (501 elsewhere).

## Snoozing a thread

- `POST /api/flag { id, snoozed }` with `snoozed` a time in milliseconds hides the thread from the main list until then; `null` wakes it. `SessionMeta.snoozed` reports the time while it is in the future, and it is stored with the thread. A snoozed thread that needs an answer shows in the main list again.

## Podyum skills

- `GET /api/skills/builtin` → `{ installed, roots, skills: { name, description, state }[] }`. The skills ship in `src/orchestrator/skills-builtin/` with the `podyum-` prefix. `state` per skill is `missing`, `current`, `old` (an update is ready), `edited` (the user changed the installed copy) or `taken` (a folder of that name is not Podyum's).
- Each skill also has `same`, names of skills the user already has that do the same job, and `parked`, the ones Podyum set aside for it. Turning a Podyum skill on moves its twins from the user's skill folders into `~/.podyum/skills-off` (listed in `~/.podyum/skills-off.json`); turning it off moves them back, unless a folder of that name exists again. The response says how many were `parked`, `restored` and `kept`.
- `POST /api/skills/builtin { on, name? }` with `name` turns one skill on or off. Without it, it installs into `~/.claude/skills` and `~/.agents/skills`, or removes them. Each installed folder carries `.podyum.json` with a hash; folders that were edited or are not Podyum's are never overwritten or removed and come back in `left`. The daemon updates already installed skills when it starts.

## Checks after a turn, format on edit, tighter review

- `Settings.checks?: { on: boolean; command?: string; rounds?: number; format?: string }`, merged key by key; `command` and `format` are one line of at most 500 characters (empty removes them), `rounds` is 1 to 5 (default 2). `checks: null` removes it; an object with nothing set is dropped.
- `GET /api/scripts` also gives `check: string | null`: the command found for the folder when `checks.command` is empty. In order: a `package.json` script `typecheck`, `type-check`, `check-types`, `check`, `lint`, `test` (the npm placeholder "no test specified" is skipped), run as `<runner> run <name>`; `npx tsc --noEmit` (`bunx` with bun) when there is a `tsconfig.json`; `cargo check` for `Cargo.toml`; `go vet ./...` for `go.mod`; otherwise none.
- When a turn of a thread (not a role task) ends normally and changed files: with `format` set, `<format> <changed files that still exist>` runs once in the thread's folder (failures are a notice, the flow goes on). Then, with `on`, the check command runs in a shell in the thread's folder (180 s limit, output capped). The thread gets notices: "Running checks: <cmd>", then "Checks passed: <cmd>", or on a non-zero exit "Checks failed ..." and a message to the agent with the command and the last 80 lines of output (at most 8000 characters) asking it to fix the errors and change nothing else. The turn answering it is checked again; after `rounds` failed fixes for one user message the notice is "Checks still failing after N rounds: <cmd>" and nothing more happens. A timeout or a command that is not found (exit 127) only posts a notice.
- Nothing is sent when the thread started another turn, has queued messages, or got a new user message while the command ran.
- The review role (`team.review`) starts only after the checks passed, or when checks are off or no command is found; it gets every file changed since the user's message, fix rounds included. It is asked to review only the diff of those files, report only problems of correctness, security or data loss, label each finding `[high]`, `[medium]` or `[low]`, and answer "No issues found." when clean. Only high and medium findings are sent back (a review without labels is sent back whole); a review with only low findings posts a notice instead. The turn answering a review is checked again but never reviewed again.

## Plan first

- `POST /api/spawn` and `POST /api/prompt` take `plan?: boolean`. When true the server appends a short planning note (`PLAN_NOTE` in `core/plan.ts`, marked `[Plan first]`) to the text: the agent must not change files and answers with a markdown plan (Goal, Approach, Files to change, Acceptance criteria, Risks). The note is stored as part of the user message; clients hide it and show a "Plan" tag (`stripPlanAsk`). A plan prompt always goes to the thread's own agent, never to a role.
- `buildPlan` request `{ sessionId, itemId, model? }` and `POST /api/build-plan { id, itemId, model? }` → `SessionMeta` of a new thread with the same agent, folder and worktree, named "Build: <title>". Its first message (marked `[Build from plan]`) holds the plan (the agent reply `itemId`), the plan requests that led to it, and "Build this plan. Done means every acceptance criterion holds; run the project's checks". `specOf(items)` reads the plan back from a thread. The first thread keeps running. Errors: `itemId` is not a finished agent reply; the session is a role's.

- `POST /api/thread/export {id}` returns `{markdown}`: the thread as Markdown (messages, tool calls with their output and diffs, plans, permission answers, notices; thoughts left out). `POST /api/thread/export/save {id}` also writes it to `~/Downloads/podyum-<title>-<id>.md` (never over an existing file) and returns `{markdown, path}`; refused from the phone.
- `POST /api/thread/panel {id, on}` lets a thread's agent use the side panel browser of the desktop app (`SessionMeta.panelOn`). The agent gets an MCP server named `panel` (id `podyum-panel`) with open, read, click, type, press, scroll, back and screenshot. Calls go through the daemon; the desktop app polls `GET /api/panel/next` and answers with `POST /api/panel/result {callId, ok, data}`. Neither works from the phone.
