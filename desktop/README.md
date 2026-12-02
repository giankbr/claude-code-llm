# Maestro desktop

A Tauri window around `maestro web`. There is one GUI (`src/orchestrator/web/app.html`);
the browser and this app show the same page.

## How it works

1. The app finds the `maestro` command: `MAESTRO_BIN` if set, else its own `PATH`,
   else the `PATH` of your login shell. An app opened from the Dock gets a bare
   `PATH`, so the login shell is asked; that `PATH` is also what the agents get.
2. It starts `maestro web --port <free port>` and waits for it to answer.
3. The window shows that page. If maestro cannot start, the window says why.

Closing the app stops the web server it started. The maestro daemon is a
separate process and keeps running, so threads are still there when you open
the app (or `maestro web`, or the TUI) again.

Links that leave maestro, such as a pull request, open in your browser.

## Run and build

From the repository root:

```sh
bun run desktop         # run in development
bun run desktop:build   # build desktop/src-tauri/target/release/bundle/macos/Maestro.app
```

Needs Rust (`cargo`) and, for the app itself, `maestro` installed so that it
works in a terminal.

## Icon

`node scripts/make-desktop-icon.mjs` draws `desktop/app-icon.png`; then
`cd desktop && bunx tauri icon app-icon.png` cuts the sizes into `src-tauri/icons`.

## Limits

- The app does not bundle maestro or Node; it uses the ones installed on the machine.
- The bundle is not signed or notarized, so it is for this machine, not for handing out.
- If the app is killed (not quit), the web server it started can be left running.
- Built and run on macOS only so far.
