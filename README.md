# cdp-scavenge

`cdp-scavenge` records a Chromium session into an evidence-linked context package for software and security agents. It is built to answer:

- What did the user and browser do, and in what order?
- Which HTTP exchange, frame, worker, script, or bundle caused an observation?
- Which response bytes and request payloads were actually captured?
- Where should an agent look next without loading an entire trace or minified application?
- Which captured HTTP request can be reproduced under explicit authorization?

It is a recorder and context indexer, not a proxy, crawler, scanner, exploit framework, or deterministic whole-browser replay system.

## What it captures

- Passive HTTP request/response metadata, headers, request bodies, redirect hops, failures, WebSockets, SSE, and content-addressed response bodies.
- Explicit response body states: `complete`, `bodyless`, `partial`, `unavailable`, or `pending`. Missing data is never presented as an empty response.
- Immutable recorder-owned `hopId` values, because CDP may reuse one `requestId` across redirect hops.
- Scripts, stylesheets, inline source maps, initiator stacks, frames, workers, console output, exceptions, storage, and raw CDP journals.
- Privacy-conscious semantic user actions and navigations. Input values and printable keystrokes are not retained.
- Chrome trace events for narrow timing and execution analysis.
- Compact endpoint, dependency, source-route, and code-signal indexes with provenance and bounded output.
- An integrity manifest plus a capture-specific guide and normalized inventories for agents.

Heavy terminal snapshots—screenshot, DOM snapshot, MHTML, accessibility tree, HTML, and layout—are opt-in because they are expensive and usually poor first-pass LLM context.

## Quick start

The published CLI requires Node.js 20+ and a Chromium-family browser. It can run without installing the package globally:

```bash
npx cdp-scavenge capture 'https://example.com' --interactive
```

For source development, install [Bun](https://bun.sh), then run:

```bash
bun install
bun run src/cli.ts capture 'https://example.com' --interactive
```

Use the browser normally, then press `Ctrl+C`. The command writes one directory below `./artifacts/`.

Inspect and verify the result before giving it to an agent:

```bash
npx --package=cdp-scavenge cdp-inspect artifacts/<capture> --verify
```

Give the complete directory to the agent and tell it to start with `agent/README.md`. Keep the directory intact so evidence links and manifest hashes remain valid.

Captures can contain authorization headers, cookies, API keys, personal data, source code, and complete API responses. Share them only with systems authorized to process that data.

## Querying without loading the whole capture

The main executable includes a read-only, bounded query interface. This is the preferred agent access path:

```bash
npx cdp-scavenge query <capture> summary
npx cdp-scavenge query <capture> requests --method=POST --limit=25
npx cdp-scavenge query <capture> exchange '<hop-id>'
npx cdp-scavenge query <capture> body '<hop-id>' --max-bytes=65536
npx cdp-scavenge query <capture> body '<hop-id>' --request --max-bytes=65536
npx cdp-scavenge query <capture> scripts --url-contains=app --limit=25
npx cdp-scavenge query <capture> source '<script-id>' --offset=0 --max-bytes=65536
npx cdp-scavenge query <capture> leads endpoints --limit=50
npx cdp-scavenge query <capture> actions --limit=50
```

List commands return `nextOffset` when more rows exist. Body and source commands return bounded byte slices with their own `nextOffset`; binary slices are base64. A call can return at most 500 records or 1 MiB. URL query values and sensitive header values are redacted unless `--include-sensitive` is explicitly supplied to `requests` or `exchange`. Body reads are explicit and may expose secrets.

Installed aliases are also available as `cdp-query`, `cdp-replay`, and `cdp-inspect`. With `npx`, the unified `npx cdp-scavenge query ...` and `npx cdp-scavenge replay ...` forms are simpler; `npx --package=cdp-scavenge cdp-inspect ...` verifies capture integrity.

## Capture options

```text
--app=<name>              Chrome (default), Chromium, Brave, Edge, or Helium
--app-path=<path>         Explicit Chromium-compatible executable
--cdp=<endpoint>          Existing CDP HTTP/WS endpoint or port
--launch                  Force a new browser instead of auto-attaching
--out=<directory>         Artifact parent directory (default: ./artifacts)
--duration=<seconds>      Capture window (default: 30)
--interactive             Capture until SIGINT or SIGTERM
--user-data-dir=<path>    Persistent Chromium profile
--headless                Launch headless
--no-trace                Disable Chrome tracing
--snapshots               Add heavy DOM/MHTML/screenshot/AX/layout artifacts
--fetch-source-maps       Actively fetch referenced source maps with browser credentials
```

Remote source-map fetching is off by default because it makes an additional authenticated request and is therefore not passive. Inline source maps are captured without that flag.

To record an existing authenticated browser session, launch that browser with remote debugging and attach:

```bash
bun run src/cli.ts 'https://example.com' --cdp=http://127.0.0.1:9222 --interactive
```

To make an external browser process attachable, launch it with remote debugging enabled:

```bash
# Example for macOS with Microsoft Edge:
"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" --remote-debugging-port=9222
```

## Agent-facing output

```text
<capture>/
├── agent/
│   ├── README.md                 capture-specific workflow and limitations
│   ├── index.json                schema-v2 overview and bounded root indexes
│   ├── requests.jsonl            complete normalized request-hop inventory
│   ├── scripts.jsonl             complete captured-script inventory
│   └── leads/
│       ├── endpoints.json        grouped and templated observed endpoints
│       ├── dependencies.json     dependency leads from source-map evidence
│       ├── source-routes.json    route/path strings with source provenance
│       ├── code-signals.json     security-relevant code navigation leads
│       └── trace-summary.json    bounded timing, user-timing, and long-task leads
├── actions/
│   ├── events.jsonl              redacted semantic user actions
│   └── navigations.jsonl         navigation timeline
├── network/
│   ├── exchanges.jsonl           normalized immutable request-hop ledger
│   ├── requests.jsonl            raw request events
│   ├── responses.jsonl           raw response events
│   ├── request-body-map.jsonl    request payload evidence
│   ├── body-map.jsonl            response payload evidence and body state
│   ├── bodies/                   content-addressed response bytes
│   ├── request-bodies/           content-addressed request bytes
│   ├── websockets.jsonl          socket handshakes and frames
│   ├── event-source.jsonl        SSE messages
│   └── failures.jsonl            failed loads
├── sources/                      scripts, maps, styles, and metadata
├── runtime/                      console and exception records
├── targets/                      target/frame/worker graph
├── events/                       raw per-session CDP journals
├── page/                         lightweight metadata; heavy files only with --snapshots
├── storage/                      cookies and scoped origin storage
├── trace/                        raw Chrome trace and completion record
├── warnings.jsonl                collection gaps and failed CDP operations
└── manifest.json                 sizes and SHA-256 hashes
```

Derived leads are intentionally conservative. A dependency name, route string, sink keyword, or bundle match is a place to investigate—not a vulnerability claim. Every lead retains a path and source position or other provenance where available.

## Reproducibility and HTTP replay

The action and navigation logs provide a semantic timeline that an agent can use to reproduce a flow in a browser. They are not rrweb-style DOM replay: values are redacted, timing is observational, and UI state can change.

Each normalized HTTP exchange can be selected by immutable `hopId`. Replay is dry-run by default and prints only a sanitized plan:

```bash
npx cdp-scavenge replay <capture-directory> '<hop-id>'
```

Actual execution is deliberately gated:

```bash
npx cdp-scavenge replay <capture-directory> '<hop-id>' \
  --execute \
  --allow-origin=https://example.com \
  --acknowledge-side-effects
```

Captured credential headers remain excluded unless `--include-credentials` is also provided. Only `http:` and `https:` URLs are accepted, the exact origin must match, incomplete request bodies are rejected, and fetch-controlled headers are stripped.

Replay sends a new HTTP request outside Chromium. It does not reproduce browser cookies unless explicitly included, service-worker behavior, same-site policy, TLS/browser fingerprinting, page state, timing, or redacted input. Authorization to analyze a capture is not authorization to replay it.

## Honest comparison

| Tool class | Better than cdp-scavenge at | cdp-scavenge is better at |
|---|---|---|
| mitmproxy / Burp / Charles | Wire-level interception, editing traffic, non-browser clients, proxy workflows | Browser initiators, scripts, frames/workers, action linkage, source maps, and agent-ready context without a proxy |
| Playwright tracing | Deterministic automation integration, screenshots, DOM snapshots, test-step replay | Passive use of a real profile/session, raw CDP evidence, body-state honesty, source/dependency leads, and portable agent indexes |
| Chrome DevTools Recorder | Exporting and replaying UI steps | Network/body evidence, bundles, target graphs, trace, storage, provenance, and security investigation context |
| HAR | Portable HTTP exchange interchange | Redirect-hop identity, request/response body state, initiators, scripts, source maps, actions, raw events, and evidence linkage |
| rrweb / session replay | Visual UI reconstruction | Lower-noise technical context, HTTP/source causality, privacy by default, and security-oriented evidence navigation |

For its narrow target—turning one Chromium session into organized, provenance-linked context for an LLM agent—this project is designed to be stronger than those general tools. It is not yet justified to call it universally “the best”: it still needs broad real-browser soak testing, HAR import/export, and validation across large/streaming applications before making that claim credibly.

## Capture reliability model

The recorder enables Network before resuming auto-attached targets, requests durable CDP messages where supported, and arms `Network.streamResourceContent` at `responseReceived`. It writes buffered and subsequent `dataReceived` chunks directly to disk, then uses `Network.getResponseBody` only as fallback. Request POST data omitted from the event is recovered with `Network.getRequestPostData` when possible.

This is substantially more reliable than waiting until the end and asking CDP for every body, but it is not packet capture. Chromium may still omit bytes, targets may terminate abruptly, unsupported CDP versions can reject methods, and activity before attachment is absent. Those cases are surfaced in body state and `warnings.jsonl` rather than hidden.

## Development

```bash
bun run check
bun run build
npm pack --dry-run
```

These run the tests/typecheck, produce Node-compatible npm executables, and inspect the publish payload.
