# CDP Scavenge Design

## Goal

Build a standalone Bun/TypeScript CLI that opens a URL in a Chromium-family browser or attaches to an existing CDP endpoint, then preserves enough browser evidence to reconstruct application behavior and trace API/data flows later.

## Command surface

```text
cdp-scavenge <url> [--app=Helium] [--app-path=<path>] [--cdp=<endpoint>]
  [--out=<directory>] [--duration=<seconds>] [--interactive]
  [--user-data-dir=<directory>] [--headless] [--no-trace]
```

- `--app=Helium` resolves common macOS, Linux, and Windows executable locations and launches a dedicated browser process with a free remote-debugging port.
- `--app-path` launches an explicit Chromium-compatible executable.
- `--cdp` attaches to a browser already started with remote debugging. This mode retains its authenticated state.
- Launch mode uses an isolated temporary profile unless `--user-data-dir` is supplied. A supplied profile makes login state reusable across runs.
- Default capture lasts 30 seconds. `--interactive` captures until Enter or process signal.

## Architecture

Use `chrome-remote-interface` directly. It exposes raw CDP events and commands without Playwright filtering. Keep modules narrow:

- `cli.ts`: argument parsing, validation, lifecycle, exit codes.
- `browser.ts`: executable resolution, browser launch, CDP readiness, cleanup.
- `session.ts`: target discovery, auto-attach, domain setup, capture coordination.
- `network.ts`: request/response events, POST data, response bodies, WebSocket frames, SSE messages, security details.
- `sources.ts`: parsed scripts, inline/eval sources, source maps, stylesheets.
- `snapshot.ts`: DOM snapshot, MHTML, HTML, screenshots, accessibility tree, layout metrics.
- `storage.ts`: cookies plus local/session storage, IndexedDB metadata/data, Cache Storage entries, service workers.
- `artifact-store.ts`: deterministic paths, atomic writes, content-addressed bodies, JSONL event streams, checksums and manifest.

Every target gets its own CDP session. New page, iframe, worker, shared-worker, and service-worker targets auto-attach with flattening enabled. Capture failures become structured warnings; one unsupported domain must not abort the run.

## Captured artifacts

Each run creates a timestamped folder containing:

- Browser/version/command metadata and final manifest with SHA-256 checksums.
- Raw CDP event JSONL grouped by target and domain.
- Full request and response metadata, headers, cookies, timing, initiators, redirects, POST bodies, response bodies, WebSocket frames, and event-stream messages.
- JavaScript sources including inline/eval scripts, discovered bundles, stylesheets, and downloaded source maps when available.
- DOM snapshot, MHTML, rendered HTML, accessibility snapshot, full-page screenshot, and performance metrics.
- Cookies, local/session storage, Cache Storage, IndexedDB inventory/data where CDP permits, service workers, and target graph.
- Optional Chrome trace covering navigation and interaction window.

Binary bodies are stored content-addressed. Metadata maps request IDs and URLs to body hashes, MIME types, encodings, and file paths. Secrets remain intact; scavenger output intended as forensic evidence.

## Data flow

1. Parse CLI and create artifact directory.
2. Attach to supplied CDP endpoint or launch selected browser and discover its endpoint.
3. Enable target discovery/auto-attach before navigation.
4. Enable capture domains on every attached target.
5. Navigate primary page to requested URL and record interaction window.
6. Drain response bodies and late events, then take terminal snapshots.
7. Stop trace, close only browser processes launched by CLI, write manifest and concise summary.

## Reliability and limits

- Use large CDP network buffers and persist artifacts as events arrive.
- Never overwrite an existing run.
- Sanitize filenames while preserving original URLs in metadata.
- Handle SIGINT/SIGTERM through the same finalization path.
- Mark unavailable/evicted CDP bodies explicitly instead of silently omitting them.
- Attaching cannot retroactively capture requests made before attachment.
- Browser-level encrypted credential stores and TLS plaintext outside browser-observed CDP traffic remain out of scope.

## Verification

- Unit tests cover CLI parsing, app resolution, filename/content hashing, JSONL output, and request lifecycle correlation.
- Integration fixture serves HTML, JS, CSS, source map, fetch POST/response, WebSocket, storage, worker, and service worker behavior.
- Smoke test launches an installed Chromium-family browser when available and asserts manifest, network body, source, DOM, screenshot, storage, and graceful finalization artifacts.

