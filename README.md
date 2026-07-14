# cdp-scavenge

Raw Chrome DevTools Protocol capture CLI. No Playwright.

## Run

```bash
cd "/Users/marban/Documents/Coding/SRMIST crap/cdp-scavenge"
bun install
bun run src/cli.ts 'https://app.haveloc.com' --app=Helium --interactive
```

`--app=Helium` first attaches to an existing CDP-enabled Helium. When no endpoint exists, it locates and launches Helium itself using Helium's real OS profile (`~/Library/Application Support/net.imput.helium` on macOS). Existing cookies, extensions, and login state remain available. Linux and Windows default profile paths are detected too.

To make an already-running normal Helium attachable, start it with CDP:

```bash
"/Applications/Helium.app/Contents/MacOS/Helium" --remote-debugging-port=9222
```

Use `--app=Helium --launch` only when a separate browser process/profile wanted.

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
