# Optional browser reconnect regression

This isolated check seeds a 240-message synthetic orchestrator and three failed delegations, launches a loopback server, and opens the real renderer. It checks the compact attention summary or wide failed chips, wheel scrolling, composer draft editing, menus and a dialog, then stops and restarts the server with the dialog open. It requires a socket close and a new handshake in the same document and repeats the interactions after reconnecting.

The default is Playwright WebKit at tablet dimensions with trusted touch taps; set `ISSUE_189_ENGINE=chromium` for a desktop-width Chromium run. At a wide tablet viewport, the check dismisses the modal logo menu with a trusted outside touch before and after reconnect, checks background blocking, focus restoration and body pointer unlock, then edits the composer and scrolls the transcript. It also checks Escape. The desktop run checks the corresponding mouse interaction and temporarily uses compact width to open the project details dialog. Both runs use automated keyboard text insertion and wheel scrolling. These are browser-engine checks, not native iPad Safari: they do not test a touch swipe, the iOS software keyboard, or an actual device's rendering and lifecycle. The original physical iPad freeze remains unconfirmed.

Install Playwright 1.57.0 and its WebKit and Chromium browsers in a separate directory (for example, `npm install --prefix /path/to/scratch --no-save playwright@1.57.0`, then `PLAYWRIGHT_BROWSERS_PATH=/path/to/scratch/browsers /path/to/scratch/node_modules/.bin/playwright install webkit chromium`). Supply its OS library dependencies separately. Build the Web UI in this checkout. Set `PLAYWRIGHT_MODULE` to the absolute path of that installation’s `node_modules/playwright` directory. Set `PLAYWRIGHT_BROWSERS_PATH` to its browser directory if using a private download. Then run:

```sh
bun install --frozen-lockfile
bun run webui:build
node scripts/bench/issue-189/check.cjs
ISSUE_189_ENGINE=chromium node scripts/bench/issue-189/check.cjs
```

The fixture is retained under `TMPDIR` for inspection. Run only where loopback listeners and child processes are permitted.
