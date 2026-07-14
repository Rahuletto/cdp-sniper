# cdp-scavenge

Raw Chrome DevTools Protocol capture CLI. No Playwright.

## Run

```bash
bun install
bun run src/cli.ts 'https://app.haveloc.com' --interactive
```

Chrome is the default app. Browser executable and profile discovery supports macOS, Linux, and Windows. System installs, per-user installs, and `PATH` commands are checked as appropriate for each OS.

Select another supported Chromium-family browser explicitly:

```bash
bun run src/cli.ts 'https://app.haveloc.com' --app=Helium --interactive
bun run src/cli.ts 'https://app.haveloc.com' --app=Chromium --interactive
bun run src/cli.ts 'https://app.haveloc.com' --app=Brave --interactive
bun run src/cli.ts 'https://app.haveloc.com' --app=Edge --interactive
```

Named app mode first attaches to an existing CDP-enabled browser. When no endpoint exists, it locates and launches the selected browser using its normal OS profile. Existing cookies, extensions, and login state remain available.

To make an already-running normal Helium attachable, start it with CDP:

```bash
"/Applications/Helium.app/Contents/MacOS/Helium" --remote-debugging-port=9222
```

Use `--launch` with an optional `--app=<name>` when a separate browser process/profile is wanted.

Attach to already-running CDP-enabled Helium:

```bash
"/Applications/Helium.app/Contents/MacOS/Helium" \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/.cdp-scavenge/helium-profile"

bun run src/cli.ts 'https://app.haveloc.com' \
  --cdp=http://127.0.0.1:9222 \
  --interactive
```

## Captures

Default output under `./artifacts/<timestamp>-<host>/`:

- raw CDP events per target
- request/response headers, POST data, redirects, timing, initiators
- response bodies, WebSocket frames, SSE messages
- external, inline, and eval JavaScript sources; stylesheets
- DOM snapshot, HTML, MHTML, screenshot, accessibility tree
- cookies, local/session storage, Cache Storage bodies, IndexedDB inventory
- browser targets, console, exceptions, logs, performance, Chrome trace
- SHA-256 manifest

Use `--duration=60`, `--out=./loot`, `--no-trace`, `--headless`, or `--app-path=/path/to/chromium` as needed.
