<p align="center"><img src="desktop/app-icon.png" width="112" alt="Podyum logo" /></p>

<h1 align="center">Podyum</h1>

<p align="center">One window for all your coding agents.</p>

Podyum runs Claude Code, Codex, OpenCode and Gemini CLI side by side, keeps every conversation as a thread, checks what the agents change, and lets you hand work from one agent to another.

It is a desktop app (Tauri), a browser GUI and a CLI over the same local daemon. Everything runs on your machine with the agent CLIs you already have installed and signed in to.

![A thread with the files it changed and the app running in the browser panel](docs/screenshots/thread.jpg)

## What it does

**Threads**
- Each task is a thread with its own agent, folder and history. Agents keep running when you close the window.
- Switch agent or model mid-thread, fork a thread, edit an earlier message to branch from there, or move it to another folder. The new agent gets the conversation so far.
- Every turn that edits files ends with a card of the changed files and their diffs. Comment on any line of a diff and send the comments to the agent at once, like a pull request review.
- Attach images by button, paste or drop. Images up to 40 MB are made smaller before sending (under 5 MB, longest edge 2576px). Search, pin, snooze and archive threads.
- **Saved prompts.** Keep messages you send often in Settings, Prompts and pick them with `/` in the message box. A word in braces, like `{file}`, is selected for you to type over.
- Copy a thread as Markdown or save it to Downloads, from `⌘K`.
- Permission prompts show the command in a card with Allow and Deny; once answered they fold into one line.
- **Compare.** Send one message to up to four agents, each in its own worktree, and see their changes and check results side by side. Keep the best one.
- **Fallback.** When an agent hits its plan limit, the thread moves to the agent you pick and your last message is sent again.
- Threads get a short title from Claude Haiku after the first reply when the agent gives none.

**Better results**
- **Checks after each turn.** After a turn that changed files, Podyum runs the project's typecheck, lint or tests (found per folder, or your own command). When they fail, the agent gets the errors and fixes them, up to a set number of rounds.
- **Plan first.** The agent replies with a plan (goal, files, acceptance criteria, risks) and edits nothing. Build from the plan in a fresh thread; the reviewer checks the work against it.
- **Review.** A reviewer role reads the diff once the checks pass and sends only high and medium findings back.
- **Podyum skills.** Nine short skills for verifying, debugging, tests, plans, reviews, UI design, UI audits, browser checks and recreating a website from a reference, installed for Claude, Codex, OpenCode and Gemini. While one is on, your own skill that does the same job is set aside and comes back when you turn it off.

**Browser**
- A Browser panel finds the dev servers running in the thread's folder and shows them inside the app, at desktop, tablet or phone width.
- Type a port, a web address or a file path (`~/site/index.html`) to open it there.
- In the desktop app the panel is a real browser (WebKit) with tabs down its side, back and forward, and sign-ins that stay. Every site opens there, not only local ones. Type an address to go there, or words to search Google. Pages open as the phone site by default; the monitor button switches a tab to the desktop site.
- **Agent access.** Turn it on per thread and the agent opens pages, reads them, clicks, types and takes screenshots there, with your sign-ins, while you watch. When an agent runs `open https://...` or opens a local `.html` file, the page opens in the panel instead of your default browser.
- **Your Chrome.** Turn it on in Settings and agents can also drive your own Chrome (Chrome 144 or newer, through `chrome-devtools-mcp --autoConnect`). Enable it once at `chrome://inspect/#remote-debugging`; Chrome asks you each time an agent connects.
- Agents get a headless browser (Playwright MCP) when a message is about a website, a link, cloning or research. They open pages, click through them, read console errors and take screenshots. The screenshots show in the thread and the pages they open show in the Browser panel. Set it to Off, When needed or Always in Settings, MCP servers.

**Work around the agents**
- **Roles.** Give agents a job (Planner, Coder, Reviewer, Tester). Send a message to one with `@role`, or let Podyum route it.
- **Git per task.** A thread can work in its own worktree and branch, then commit, push and open a pull request. Podyum can watch the pull request and pass new review comments and failing checks to the agent.
- **Queue.** Line up tasks and let them run one after another, each in a new thread with its checks and review.
- **Automations.** Give an agent a prompt on a schedule. Runs are skipped while the plan is nearly used up.
- **Usage.** Plan limits of Claude and Codex, and token usage of Claude Code, Codex, OpenCode and Gemini CLI, read from their local logs.
- **MCP servers.** Shows the servers your agent CLIs already have, shares one with every agent, and turns servers off per thread.
- **Phone.** Open Podyum from your phone over the local network or Tailscale, and get its notifications there through ntfy.
- **Terminal, TUI and CLI** for when you would rather stay in a shell. `podyum tui` lists threads by folder, shows the conversation, lets you write to an agent and answer its permission prompts with 1 to 4.

**Look**
- Light and dark themes, Satoshi or the system font, buttons with depth, an ASCII field on the start screen and tilting cards in Compare. Motion turns off when the system asks for reduced motion.

<table>
  <tr>
    <td><img src="docs/screenshots/plan.jpg" alt="A plan with acceptance criteria and a Build from this plan button" /></td>
    <td><img src="docs/screenshots/checks.jpg" alt="The Checks settings" /></td>
  </tr>
  <tr>
    <td align="center">Plan first, then build it in a fresh thread</td>
    <td align="center">Checks after each turn</td>
  </tr>
</table>

![The start screen](docs/screenshots/launch.jpg)

## Requirements

- macOS. Windows builds in CI (`.github/workflows/windows.yml`) but is not tried on a real machine yet
- [Node](https://nodejs.org) 26 or newer (the daemon runs TypeScript directly, no build step)
- [Bun](https://bun.sh) for installing and for the web UI build
- Rust (`cargo`) for the desktop app only
- At least one agent CLI on your `PATH`: `claude`, `codex`, `opencode`, `gemini`

## Install

```bash
git clone https://github.com/giankbr/podyum.git
cd podyum
bun install
ln -s "$PWD/bin/podyum" ~/.local/bin/podyum   # any folder on your PATH
```

On Windows, run `bun install` then `npm link` in the clone, so `podyum` works in a terminal. The desktop installer comes from the `windows` workflow run, under Artifacts.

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

Keyboard: `⌘K` search and commands, `⌘N` new thread, `⌘1` to `⌘9` tabs, `⌘F` find in a thread, `⌘/` all shortcuts.

## Turn on the extras

They are off until you turn them on, because they run commands in your projects or write to folders outside Podyum:

1. **Settings → Checks**: check after each turn.
2. **Settings → Skills**: Podyum skills.
3. **Settings → MCP servers → Your Chrome**: agents drive your own Chrome.

## Layout

| Path | What |
|---|---|
| `src/orchestrator/` | daemon, CLI, web server ([README](src/orchestrator/README.md), [API contract](src/orchestrator/CONTRACT.md)) |
| `src/orchestrator/skills-builtin/` | the Podyum skills ([notice](src/orchestrator/skills-builtin/NOTICE.md)) |
| `webui/` | React GUI, built into `src/orchestrator/web/ui/` |
| `desktop/` | Tauri shell around `podyum web` ([README](desktop/README.md)) |
| `bin/` | `podyum` command |

State lives in `~/.podyum`.

## Develop

```bash
bun test src/orchestrator          # tests
npx tsc --noEmit                   # type check
cd webui && bun run build          # rebuild the GUI
```

## Credits

`podyum-frontend-design` is the frontend-design skill from [anthropics/skills](https://github.com/anthropics/skills) (Apache 2.0). The process skills are short rewrites inspired by [obra/superpowers](https://github.com/obra/superpowers) (MIT). See the [notice](src/orchestrator/skills-builtin/NOTICE.md).
