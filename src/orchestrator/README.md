# Podyum Orchestrator (`podyum`, also `maestro`)

Herdr/T3-style control plane for coding agents. A persistent local **daemon**
runs each agent CLI (`claude`, `codex`, `opencode`, …) inside its own **PTY**;
a thin **`maestro`** client talks to the daemon over a unix socket.

Agents keep running when the client exits — only the daemon owns them.

## Why Node (not Bun)

`node-pty` is a native addon that fails under Bun (`posix_spawnp failed`). The
daemon therefore runs under **Node** (`node src/orchestrator/core/daemon.ts`).
The rest of the repo stays on Bun. Node 26 runs the `.ts` sources directly via
type-stripping, so **no build step**.

> Node strip-only mode forbids non-erasable TS (parameter properties, enums).
> Keep orchestrator code to erasable types only.

Bun's installer drops the exec bit on `node-pty`'s `spawn-helper`; the
`postinstall` hook (`scripts/fix-pty.mjs`) restores it after every install.

## Usage

```bash
maestro run claude                 # spawn a preset agent (claude|codex|opencode|bash)
maestro run -- <cmd> [args]        # spawn any raw command in a PTY
  --name <label>  --cwd <dir>  --follow
maestro ls                         # list sessions (id, status, agent, exit code, cwd)
maestro tui                        # live multi-pane dashboard (sidebar · output · input)
maestro attach <id>                # full-screen passthrough to a session (Ctrl-] to detach)
maestro web [--port N]             # browser GUI (dark, T3/Troupe-style) at 127.0.0.1:4123
maestro logs <id> [--follow] [--tail N]
maestro send <id> <text> [--raw]   # write input to a session (adds Enter unless --raw)
maestro report <text>              # (inside a session) deliver a report to the parent
maestro state <working|idle|done|blocked>  # (inside a session) report status
maestro diff <id>                  # the session branch's changes
maestro commit <id> [-m <msg>]     # commit the session's worktree (auto msg if none)
maestro push <id>                  # push the session branch
maestro pr <id>                    # open a PR (gh, auto title/body)
maestro kill <id>                  # SIGTERM, escalates to SIGKILL after 2s
maestro rm <id>                    # kill + remove worktree (keeps the branch)
maestro daemon <start|stop|status> # the daemon auto-starts on first `run`
```

Session ids are `t1`, `t2`, … (counter persists across daemon restarts).

## Agent-to-agent (lineage)

Every session gets `MAESTRO_SESSION` and `maestro` on its `PATH`, so an agent can
spawn and steer helpers from inside its own turn:

```bash
maestro run --name reviewer claude     # child auto-links to the current session as parent
maestro report "done: diff looks good" # child → parent's input: <maestro from="t4 reviewer">…</maestro>
```

- A child links to its parent automatically (`--no-parent` opts out, `--parent <id>` overrides).
- `maestro report` and automatic child-exit notices land in the **parent's PTY input**,
  framed as `<maestro from="t4 reviewer">…</maestro>` (hc-style).
- `maestro ls` renders the parent→child forest (T3 "lineage").

## Status protocol (OSC 7501)

Agents report their own state (Herdr-style) by emitting an OSC escape to their
terminal; the daemon parses it out of the PTY stream and `maestro ls` shows it
(`◆ working`, `⚑ blocked`, `○ idle`, `✓ done`):

```bash
maestro state working              # from inside a session
printf '\e]7501;state=blocked\e\\' # or emit the escape directly (any language)
```

Unknown aliases map through (`busy`→working, `waiting`→blocked). The sequence is
stripped from logs, and split-across-chunk escapes are reassembled.

## Git per task (T3-style)

`maestro run --branch` gives a session its own git worktree and branch, so the
agent works in isolation without touching your checkout:

```bash
maestro run --branch --name fix claude   # worktree under ~/.maestro/worktrees,
                                          # branch maestro/fix-<key> off current HEAD
maestro diff   <id>                       # status + diffstat vs base
maestro commit <id> -m "fix the thing"    # stage + commit in the worktree
maestro push   <id>                       # push -u origin <branch>
maestro pr     <id>                       # gh pr create --fill
maestro rm     <id>                       # kill + git worktree remove (branch kept)
```

Git runs client-side in the worktree; the daemon just stores each session's
`{repo, branch, worktree, base}` so the commands can find it by id.

## TUI (`maestro tui`)

A live blessed dashboard (runs under Node):

- **Sidebar** — the session forest with status glyphs and self-reported state,
  updated every second.
- **Output pane** — streams the highlighted session's PTY output live.
- **Input bar** — type and press Enter to send a line to that session.
- Keys: `↑/↓` navigate, `Tab` toggle list/input, `k` kill, `q` quit.

The output pane shows a **faithfully rendered screen**: each session runs through
a headless terminal emulator (`@xterm/headless`) on the daemon, and the TUI polls
its serialized screen (`screen` request), so full-screen agents like interactive
`claude` render with correct layout and colour — not a smushed tail.

For full *interaction* with a full-screen agent, **attach**:

```bash
maestro attach <id>   # raw bidirectional passthrough to the real terminal
                      # (the agent renders exactly); Ctrl-] to detach
```

`attach` gives the overview (TUI) + real-terminal split that Herdr uses; true
in-pane emulation is left to the GUI phase.

## Browser GUI (`maestro web`)

A dark, T3/Troupe-style GUI in the browser — a tiny local HTTP server
(`127.0.0.1:4123`) that proxies the daemon (poll-based, no extra deps):

- grouped session sidebar with live status dots,
- an output pane that renders the emulator screen (ANSI→HTML, colour kept),
- spawn / send / kill controls.

It reuses the same daemon as the CLI/TUI, so sessions are shared. A Tauri desktop
shell can later just point a WebView at this URL — the GUI itself is done here.

## Multi-machine (SSH)

Reach a daemon on another box over SSH — its unix socket is forwarded to a local
one and every command routes through it (agents keep running there):

```bash
maestro machine add vps user@host     # resolves the remote ~/.maestro socket over ssh
maestro machine ls
maestro --machine vps run claude      # spawn on the remote daemon
maestro --machine vps tui             # watch the remote agents
maestro --machine vps attach t3
```

Needs key-based SSH (`BatchMode`) and `maestro` installed on the remote (its
daemon is started best-effort via `ssh … maestro daemon start`). Machines live in
`~/.maestro/machines.json`.

## Layout

| File | Role |
|------|------|
| `paths.ts` | state dir (`~/.maestro`), socket/pid paths |
| `protocol.ts` | NDJSON wire types (`Request`/`Response`/`Event`) + framing |
| `core/session.ts` | `AgentSession`: one PTY, output ring buffer, status events |
| `core/manager.ts` | `SessionManager`: presets, spawn, id counter, lifecycle |
| `core/daemon.ts` | unix-socket server, request dispatch, log-follow subscriptions |
| `client.ts` | `OrchestratorClient`, `isDaemonRunning`, `ensureDaemon` (auto-start) |
| `git.ts` | per-session worktree/branch helpers (client-side) |
| `tui.ts` | blessed multi-pane dashboard |
| `cli/maestro.ts` | the `maestro` command |

## Roadmap

- [x] **Phase 1** — core daemon + PTY spawn, `maestro` CLI (run/ls/logs/send/kill)
- [x] **Phase 2** — agent-to-agent: parent/child lineage, `maestro report`, exit notices, tree `ls`
- [x] **Phase 3** — status protocol (OSC 7501: working/idle/done/blocked), shown in `ls`
- [x] **Phase 4** — git-per-task: worktree+branch per session, diff/commit/push/pr/rm (T3-style)
- [x] **Phase 5** — TUI multi-pane dashboard (blessed): sidebar · live output · input
- [x] **Terminal emulation** — headless `@xterm/headless` per session; `screen` request renders a faithful preview in the TUI
- [x] **SSH multi-machine** — `maestro machine add` + `--machine <name>` route over an SSH-forwarded socket
- [x] **GUI** — `maestro web` browser GUI (dark, T3/Troupe-style) over the daemon; Tauri shell is a thin wrapper later
- [x] **Polish** — unit tests (`bun test`) for the pure render/sidebar/sanitize logic
- [ ] next — native Tauri shell (wrap the web GUI), config file, more coverage
