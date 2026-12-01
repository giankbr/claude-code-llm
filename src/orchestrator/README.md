# Sengiku Orchestrator (`sg`)

Herdr/T3-style control plane for coding agents. A persistent local **daemon**
runs each agent CLI (`claude`, `codex`, `opencode`, …) inside its own **PTY**;
a thin **`sg`** client talks to the daemon over a unix socket.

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
sg run claude                 # spawn a preset agent (claude|codex|opencode|bash)
sg run -- <cmd> [args]        # spawn any raw command in a PTY
  --name <label>  --cwd <dir>  --follow
sg ls                         # list sessions (id, status, agent, exit code, cwd)
sg logs <id> [--follow] [--tail N]
sg send <id> <text> [--raw]   # write input to a session (adds Enter unless --raw)
sg report <text>              # (inside a session) deliver a report to the parent
sg kill <id>                  # SIGTERM, escalates to SIGKILL after 2s
sg daemon <start|stop|status> # the daemon auto-starts on first `run`
```

Session ids are `t1`, `t2`, … (counter persists across daemon restarts).

## Agent-to-agent (lineage)

Every session gets `SENGIKU_SESSION` and `sg` on its `PATH`, so an agent can
spawn and steer helpers from inside its own turn:

```bash
sg run --name reviewer claude     # child auto-links to the current session as parent
sg report "done: diff looks good" # child → parent's input: <sg from="t4 reviewer">…</sg>
```

- A child links to its parent automatically (`--no-parent` opts out, `--parent <id>` overrides).
- `sg report` and automatic child-exit notices land in the **parent's PTY input**,
  framed as `<sg from="t4 reviewer">…</sg>` (hc-style).
- `sg ls` renders the parent→child forest (T3 "lineage").

## Layout

| File | Role |
|------|------|
| `paths.ts` | state dir (`~/.sengiku/orchestrator`), socket/pid paths |
| `protocol.ts` | NDJSON wire types (`Request`/`Response`/`Event`) + framing |
| `core/session.ts` | `AgentSession`: one PTY, output ring buffer, status events |
| `core/manager.ts` | `SessionManager`: presets, spawn, id counter, lifecycle |
| `core/daemon.ts` | unix-socket server, request dispatch, log-follow subscriptions |
| `client.ts` | `OrchestratorClient`, `isDaemonRunning`, `ensureDaemon` (auto-start) |
| `cli/sg.ts` | the `sg` command |

## Roadmap

- [x] **Phase 1** — core daemon + PTY spawn, `sg` CLI (run/ls/logs/send/kill)
- [x] **Phase 2** — agent-to-agent: parent/child lineage, `sg report`, exit notices, tree `ls`
- [ ] **Phase 3** — status protocol (OSC 7501: working/done/blocked) (Herdr-style)
- [ ] **Phase 4** — git-per-task: worktree+branch per session, commit/push/PR (T3-style)
- [ ] **Phase 5** — TUI multi-pane viewer
- [ ] later — SSH multi-machine, GUI
