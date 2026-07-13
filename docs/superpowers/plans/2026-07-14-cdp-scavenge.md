# CDP Scavenge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a standalone CLI that launches Helium or another Chromium browser, or attaches to an existing CDP endpoint, and writes a forensic artifact bundle for a supplied URL.

**Architecture:** Use `chrome-remote-interface` for browser-level target discovery and flattened target sessions. Separate launch/attach, artifact persistence, protocol capture, terminal snapshots, and CLI orchestration so capture failures can be recorded without collapsing the session.

**Tech Stack:** Bun 1.x, TypeScript 5.x, `chrome-remote-interface`, Zod, Bun test.

## Global Constraints

- Support macOS first while retaining Linux and Windows executable resolution.
- Never overwrite an existing run directory.
- Preserve raw headers, bodies, cookies, and storage values without redaction.
- Attach mode must not close a browser process it did not launch.
- Every unsupported CDP command becomes a structured warning.
- Default capture duration is 30 seconds; `--interactive` waits for Enter or a termination signal.

---

### Task 1: Project scaffold, CLI parsing, and artifact store

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `.gitignore`
- Create: `src/types.ts`
- Create: `src/args.ts`
- Create: `src/artifact-store.ts`
- Create: `test/args.test.ts`
- Create: `test/artifact-store.test.ts`

**Interfaces:**
- Produces: `parseArgs(argv: string[]): CliOptions`
- Produces: `ArtifactStore.create(baseDir, requestedUrl): Promise<ArtifactStore>`
- Produces: `store.writeJson`, `store.appendJsonl`, `store.writeContent`, `store.warn`, and `store.finalize`

- [ ] **Step 1: Add Bun package metadata and strict TypeScript configuration**

```json
{
  "name": "cdp-scavenge",
  "version": "0.1.0",
  "type": "module",
  "bin": { "cdp-scavenge": "./src/cli.ts" },
  "scripts": {
    "test": "bun test",
    "typecheck": "tsc --noEmit",
    "check": "bun test && tsc --noEmit"
  },
  "dependencies": {
    "chrome-remote-interface": "^0.33.3",
    "zod": "^4.4.3"
  },
  "devDependencies": {
    "@types/bun": "latest",
    "@types/chrome-remote-interface": "^0.31.14",
    "typescript": "^5.9.3"
  }
}
```

- [ ] **Step 2: Write failing parser and artifact-store tests**

```ts
import { expect, test } from 'bun:test'
import { parseArgs } from '../src/args'

test('parses Helium launch mode', () => {
  expect(parseArgs(['https://example.com', '--app=Helium', '--duration=12'])).toMatchObject({
    url: 'https://example.com/', app: 'Helium', durationMs: 12_000,
  })
})

test('rejects launch and attach together', () => {
  expect(() => parseArgs(['https://example.com', '--app=Helium', '--cdp=http://localhost:9222']))
    .toThrow('Choose either --cdp or browser launch options')
})
```

```ts
import { expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArtifactStore } from '../src/artifact-store'

test('stores duplicate bodies once and maps both callers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cdp-scavenge-'))
  const store = await ArtifactStore.create(root, 'https://example.com')
  const a = await store.writeContent('network/bodies', Buffer.from('same'), '.txt')
  const b = await store.writeContent('network/bodies', Buffer.from('same'), '.txt')
  expect(a).toBe(b)
})
```

- [ ] **Step 3: Run tests and verify missing-module failure**

Run: `bun test test/args.test.ts test/artifact-store.test.ts`

Expected: FAIL with module-not-found errors for `src/args.ts` and `src/artifact-store.ts`.

- [ ] **Step 4: Implement validated arguments and atomic content-addressed persistence**

`CliOptions` must contain `url`, `app`, `appPath`, `cdp`, `out`, `durationMs`, `interactive`, `userDataDir`, `headless`, and `trace`. `parseArgs` accepts `--key=value` and `--key value`, normalizes URL with `new URL`, and rejects unknown flags. `ArtifactStore` creates `<base>/<ISO timestamp>-<hostname>/`, uses SHA-256 filenames for body content, serializes JSONL appends through a per-path promise chain, records warnings in `warnings.jsonl`, and writes `manifest.json` with file sizes and SHA-256 hashes during `finalize`.

- [ ] **Step 5: Run task verification and commit**

Run: `bun test test/args.test.ts test/artifact-store.test.ts && bun run typecheck`

Expected: all tests pass and TypeScript exits 0.

```bash
git add package.json tsconfig.json .gitignore src/types.ts src/args.ts src/artifact-store.ts test
git commit -m "feat: add CLI and artifact store"
```

### Task 2: Chromium/Helium launch and CDP connection

**Files:**
- Create: `src/browser.ts`
- Create: `test/browser.test.ts`

**Interfaces:**
- Consumes: `CliOptions`, `ArtifactStore`
- Produces: `resolveBrowserExecutable(app, explicitPath, platform): Promise<string>`
- Produces: `connectBrowser(options, store): Promise<BrowserConnection>` where `BrowserConnection` exposes `client`, `endpoint`, `launched`, and `close()`

- [ ] **Step 1: Write executable-resolution and endpoint-readiness tests**

```ts
import { expect, test } from 'bun:test'
import { browserCandidates, parseDevToolsActivePort } from '../src/browser'

test('Helium macOS candidate comes first', () => {
  expect(browserCandidates('Helium', 'darwin')[0])
    .toBe('/Applications/Helium.app/Contents/MacOS/Helium')
})

test('parses DevToolsActivePort', () => {
  expect(parseDevToolsActivePort('43123\n/devtools/browser/abc\n')).toEqual({
    port: 43123, path: '/devtools/browser/abc',
  })
})
```

- [ ] **Step 2: Run test and verify missing-module failure**

Run: `bun test test/browser.test.ts`

Expected: FAIL for missing `src/browser.ts`.

- [ ] **Step 3: Implement launch and attach**

Resolve `Helium`, `Chrome`, `Chromium`, `Brave`, and `Edge` using platform candidate tables. Launch executable directly with `--remote-debugging-port=0`, `--remote-debugging-address=127.0.0.1`, `--user-data-dir=<dir>`, `--no-first-run`, and `--no-default-browser-check`; add `--headless=new` only when requested. Poll `<user-data-dir>/DevToolsActivePort` for up to 15 seconds, then connect with `CDP({ host: '127.0.0.1', port })`. Attach mode accepts an HTTP endpoint, a `ws://` URL, or bare port. `close()` sends `Browser.close` and waits for the child only in launch mode.

- [ ] **Step 4: Verify and commit**

Run: `bun test test/browser.test.ts && bun run typecheck`

Expected: tests pass and TypeScript exits 0.

```bash
git add src/browser.ts test/browser.test.ts
git commit -m "feat: launch and attach Chromium browsers"
```

### Task 3: Multi-target network and source capture

**Files:**
- Create: `src/network-capture.ts`
- Create: `src/source-capture.ts`
- Create: `src/target-session.ts`
- Create: `test/network-capture.test.ts`

**Interfaces:**
- Consumes: browser CDP client and `ArtifactStore`
- Produces: `TargetSessionManager.start(): Promise<void>` and `stop(): Promise<void>`
- Produces: `NetworkCapture.handleEvent(method, params, sessionId)` and `drain()`

- [ ] **Step 1: Write failing request lifecycle test**

```ts
import { expect, test } from 'bun:test'
import { RequestLedger } from '../src/network-capture'

test('correlates redirects and a base64 response body', async () => {
  const ledger = new RequestLedger()
  ledger.request('s1', { requestId: '1', request: { url: 'https://e.test/a', method: 'GET', headers: {} } })
  ledger.response('s1', { requestId: '1', response: { url: 'https://e.test/a', status: 302, headers: {} } })
  ledger.request('s1', { requestId: '1', request: { url: 'https://e.test/b', method: 'GET', headers: {} }, redirectResponse: { status: 302 } })
  expect(ledger.snapshot('s1', '1')?.redirects).toHaveLength(1)
})
```

- [ ] **Step 2: Run test and verify missing-module failure**

Run: `bun test test/network-capture.test.ts`

Expected: FAIL for missing `src/network-capture.ts`.

- [ ] **Step 3: Implement target auto-attach and raw event capture**

Call `Target.setDiscoverTargets({discover:true})` and `Target.setAutoAttach({autoAttach:true, waitForDebuggerOnStart:false, flatten:true})`. For every attached page, iframe, worker, shared-worker, and service-worker session, enable `Network`, `Page`, `Runtime`, `Debugger`, `Log`, `Performance`, `Security`, `ServiceWorker`, and `CSS` with unsupported-domain warnings. Persist every received CDP event to `events/<targetId>.jsonl` before specialized handling.

- [ ] **Step 4: Implement network bodies and source extraction**

Track redirects, request/response extra-info, cache/service-worker flags, timing, initiators, security details, POST data, WebSocket handshake/frames/errors, and event-source messages. On `Network.loadingFinished`, call `Network.getResponseBody`, decode base64 when required, and content-address into `network/bodies`. On `Debugger.scriptParsed`, call `Debugger.getScriptSource`; on `CSS.styleSheetAdded`, call `CSS.getStyleSheetText`. Resolve discovered source-map URLs against script URLs and fetch them through the page session with `Network.loadNetworkResource`, recording failures.

- [ ] **Step 5: Verify and commit**

Run: `bun test test/network-capture.test.ts && bun run typecheck`

Expected: tests pass and TypeScript exits 0.

```bash
git add src/network-capture.ts src/source-capture.ts src/target-session.ts test/network-capture.test.ts
git commit -m "feat: capture CDP network and sources"
```

### Task 4: Page, runtime, storage, and trace snapshots

**Files:**
- Create: `src/snapshot.ts`
- Create: `src/storage-capture.ts`
- Create: `src/trace-capture.ts`
- Create: `test/storage-capture.test.ts`

**Interfaces:**
- Consumes: attached page session, browser client, `ArtifactStore`
- Produces: `capturePageSnapshot(session, store): Promise<void>`
- Produces: `captureStorage(session, browserClient, origins, store): Promise<void>`
- Produces: `TraceCapture.start()` and `TraceCapture.stop()`

- [ ] **Step 1: Write failing storage normalization test**

```ts
import { expect, test } from 'bun:test'
import { normalizeStorageEntries } from '../src/storage-capture'

test('sorts storage keys without changing values', () => {
  expect(normalizeStorageEntries([{ key: 'z', value: '1' }, { key: 'a', value: 'secret' }]))
    .toEqual([{ key: 'a', value: 'secret' }, { key: 'z', value: '1' }])
})
```

- [ ] **Step 2: Run test and verify missing-module failure**

Run: `bun test test/storage-capture.test.ts`

Expected: FAIL for missing `src/storage-capture.ts`.

- [ ] **Step 3: Implement terminal page snapshots**

Capture `DOMSnapshot.captureSnapshot`, `Page.captureSnapshot({format:'mhtml'})`, `Runtime.evaluate` for `document.documentElement.outerHTML`, `Page.captureScreenshot({captureBeyondViewport:true})`, `Accessibility.getFullAXTree`, `Page.getLayoutMetrics`, `Performance.getMetrics`, navigation history, frame tree, and resource tree. Write each result independently and warn on unsupported commands.

- [ ] **Step 4: Implement storage and trace collection**

Capture browser cookies with `Storage.getCookies`; local/session storage through isolated runtime evaluation; Cache Storage names, entries, and bodies through `CacheStorage`; IndexedDB database names, metadata, and paginated object-store data through `IndexedDB`; service-worker registrations/versions through events. Start `Tracing` with `devtools.timeline,v8.execute,blink.user_timing,loading,netlog` and stream trace chunks to JSONL until `Tracing.tracingComplete`.

- [ ] **Step 5: Verify and commit**

Run: `bun test test/storage-capture.test.ts && bun run typecheck`

Expected: tests pass and TypeScript exits 0.

```bash
git add src/snapshot.ts src/storage-capture.ts src/trace-capture.ts test/storage-capture.test.ts
git commit -m "feat: capture page storage and trace artifacts"
```

### Task 5: CLI orchestration, fixture integration, and documentation

**Files:**
- Create: `src/session.ts`
- Create: `src/cli.ts`
- Create: `test/fixture/server.ts`
- Create: `test/integration.test.ts`
- Create: `README.md`

**Interfaces:**
- Consumes: all prior modules
- Produces: executable `cdp-scavenge` command and documented artifact contract

- [ ] **Step 1: Write integration fixture and failing smoke test**

Fixture serves HTML plus external JS/CSS/source map, writes local/session storage and IndexedDB, registers a service worker, launches a worker, performs a JSON POST/fetch, and opens a WebSocket echo. Test skips only when no supported browser executable exists; otherwise run CLI for 3 seconds and assert `manifest.json`, response body content, script source, MHTML, screenshot, cookies/storage, and terminal summary.

- [ ] **Step 2: Run integration test and verify CLI failure**

Run: `bun test test/integration.test.ts`

Expected: FAIL because `src/cli.ts` and orchestration do not exist.

- [ ] **Step 3: Implement orchestration and shutdown**

Create store, connect browser, start trace and target capture, create/navigate primary page, wait for fixed duration or Enter, drain bodies, capture terminal state, stop trace, finalize manifest, and close only launched browser. SIGINT/SIGTERM execute the same idempotent finalizer. Print run directory, request/body/script/target counts, warnings, and elapsed time.

- [ ] **Step 4: Document exact usage**

README must include:

```bash
bun install
bun link
cdp-scavenge 'https://app.haveloc.com' --app=Helium --interactive
cdp-scavenge 'https://app.haveloc.com' --cdp=http://127.0.0.1:9222 --interactive
```

Document how to start Helium with `--remote-debugging-port=9222`, how isolated and persistent profiles affect authentication, full artifact tree, capture limitations, and cleanup behavior.

- [ ] **Step 5: Run complete verification and commit**

Run: `bun run check`

Expected: all unit/integration tests pass or browser smoke test reports an explicit skip when no browser exists; TypeScript exits 0.

Run: `bun run src/cli.ts --help`

Expected: usage text includes `--app=Helium`, `--cdp`, `--interactive`, and `--user-data-dir`.

```bash
git add src/session.ts src/cli.ts test README.md
git commit -m "feat: ship CDP scavenger CLI"
```

### Task 6: Final audit and parent-folder delivery

**Files:**
- Modify only files implicated by audit findings.

**Interfaces:**
- Produces: verified standalone repository at `../cdp-scavenge`

- [ ] **Step 1: Run quality gates**

Run: `bun run check`

Expected: exit 0.

Run: `git status --short`

Expected: empty output.

- [ ] **Step 2: Run real CLI smoke capture when browser available**

Run: `bun run src/cli.ts 'data:text/html,<script>fetch("data:application/json,%7B%22ok%22:true%7D")</script>' --app=Helium --duration=3`

Expected: summary reports at least one target, request, response body, script, page snapshot, and manifest.

- [ ] **Step 3: Move repository to requested sibling path**

Move `haveloc-lookup/cdp-scavenge` to `../cdp-scavenge` after verification, preserving `.git` history. Confirm final path and rerun `bun run check` there.

