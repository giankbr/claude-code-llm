<p align="center"><img src="desktop/app-icon.png" width="112" alt="Podyum logo" /></p>

<h1 align="center">Podyum</h1>

One window for all your coding agents. Podyum runs Claude Code, Codex, opencode and others side by side, keeps every conversation as a thread, and lets you hand work from one agent to another.

It is a desktop app (Tauri), a browser GUI and a CLI over the same local daemon. Everything runs on your machine with the agent CLIs you already have installed and signed in to.

## What it does

- **Threads.** Each task is a thread with its own agent, folder and history. Agents keep running when you close the window.
- **Switch agent or model in a thread.** The new agent gets the conversation so far and carries on.
- **Roles.** Give agents a job (Planner, Coder, Reviewer, Tester, ...). Send a message to one with `@role`, or let Podyum route it by keywords.
- **Review after each turn.** A reviewer role can check the changes and send its findings back to the main agent.
- **Git per task.** A thread can work in its own worktree and branch, then commit, push and open a pull request.
- **Usage.** Plan limits (session and week) and token usage of the Claude CLI, read from its local logs.
- **MCP servers and skills.** Shows the servers your agent CLIs already have and lets you share one with every agent.
- **Terminal, TUI and CLI** for when you would rather stay in a shell.

## Requirements

- macOS (the only platform it is built and run on so far)
- [Node](https://nodejs.org) 26 or newer (the daemon runs TypeScript directly, no build step)
- [Bun](https://bun.sh) for installing and for the web UI build
- Rust (`cargo`) for the desktop app only
- At least one agent CLI on your `PATH`: `claude`, `codex`, `opencode`, ...

## Install

```bash
git clone https://github.com/giankbr/podyum.git
cd podyum
bun install
ln -s "$PWD/bin/podyum" ~/.local/bin/podyum   # any folder on your PATH
```

## Use

```bash
podyum web                # the GUI in your browser
podyum run claude         # start an agent from the terminal
podyum ls                 # list threads
podyum tui                # terminal dashboard
podyum help               # everything else
```

Desktop app:

```bash
bun run desktop:build     # desktop/src-tauri/target/release/bundle/macos/Podyum.app
```

The app is not signed, so it is meant for the machine that built it.

## Layout

| Path | What |
|---|---|
| `src/orchestrator/` | daemon, CLI, web server ([README](src/orchestrator/README.md), [API contract](src/orchestrator/CONTRACT.md)) |
| `webui/` | React GUI, built into `src/orchestrator/web/ui/` |
| `desktop/` | Tauri shell around `podyum web` ([README](desktop/README.md)) |
| `bin/` | `podyum` command (`maestro` is the old name and still works) |

State lives in `~/.podyum`. Podyum used to be called maestro: a `~/.maestro` folder is moved over on first start, and `MAESTRO_*` environment variables still count.

## Develop

```bash
bun test src/orchestrator          # tests
npx tsc --noEmit                   # type check
cd webui && bun run build          # rebuild the GUI
```
