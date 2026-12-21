# Optional WebKit reconnect regression

This isolated check seeds a synthetic workspace and launches a loopback server. It opens the real renderer with Playwright WebKit touch emulation, restarts that server while a dialog is open, and checks recovery in the same document. It uses keyboard Escape to dismiss overlays and keyboard text insertion for the composer; it does not test native iPad Safari, touch scrolling, or the software keyboard.

Install Playwright 1.57.0 and its WebKit browser in a separate directory (for example, `npm install --prefix /path/to/scratch --no-save playwright@1.57.0`, then `PLAYWRIGHT_BROWSERS_PATH=/path/to/scratch/browsers /path/to/scratch/node_modules/.bin/playwright install webkit`). Supply its OS library dependencies separately. Build the Web UI in this checkout. Set `PLAYWRIGHT_MODULE` to the absolute path of that installation’s `node_modules/playwright` directory. Set `PLAYWRIGHT_BROWSERS_PATH` to its browser directory if using a private download. Then run:

```sh
bun install --frozen-lockfile
bun run webui:build
node scripts/bench/issue-189/check.cjs
```

The fixture is retained under `TMPDIR` for inspection. Run only where loopback listeners and child processes are permitted.
