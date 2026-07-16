# CDP-Sniper

A command-line tool built in TypeScript and powered by Bun to capture forensic data directly through the Chrome DevTools Protocol (CDP).

`cdp-sniper` (CLI invocation: `cdp-scavenge`) establishes a direct, low-level connection to Chromium-family browsers. By bypassing high-level testing frameworks like Playwright or Puppeteer, it communicates directly with the browser engine to reliably capture network requests, response payloads, execution scripts, page states, and storage data.

---

## Key Features

* **Direct CDP Connection**: Uses `chrome-remote-interface` to interface directly with the browser debugger, avoiding the performance overhead and detection issues of heavy automation frameworks.
* **Cross-Platform Auto-Discovery**: Automatically locates browser binaries and profiles on macOS, Linux, and Windows for Google Chrome, Chromium, Brave, Microsoft Edge, and Helium.
* **Automatic Target Tracking**: Automatically detects and attaches to newly opened targets, including tabs, subframes, web workers, and service workers.
* **Content-Addressed Storage**: Deduplicates network response bodies and scripts by saving them under their SHA-256 content hashes.
* **Comprehensive Artifact Capture**: Records raw CDP events, network payloads, WebSocket frames, cookies, local storage, DOM snapshots, HTML/MHTML, and screenshots.
* **Chrome Tracing Integration**: Supports recording raw Chrome engine trace files for performance and execution timeline analysis.

---

## System Architecture

The following diagram illustrates how the `cdp-sniper` components interface with the browser's DevTools Protocol and orchestrate the capture workflow:

```mermaid
graph TD
    CLI[CLI Entrypoint: cli.ts / args.ts] -->|Parses options & triggers| Session[Session Coordinator: session.ts]
    Session -->|Creates run directory| Store[Artifact Store: artifact-store.ts]
    Session -->|Auto-Discovers / Launches| Browser[Browser Connection: browser.ts]
    Session -->|Spawns & Tracks Targets| TargetMgr[Target Manager: target-session.ts]
    
    TargetMgr -->|Auto-Attaches & Configures| Targets[Targets: Pages, Iframes, Workers]
    
    Session -->|Coordinates execution of| Capturers[Forensic Capturers]
    Capturers --> Network[Network Capture: network-capture.ts]
    Capturers --> Source[Source Capture: source-capture.ts]
    Capturers --> Trace[Trace Capture: trace-capture.ts]
    Capturers --> Snapshot[Snapshot Module: snapshot.ts]
    
    Network -->|Streams events & bodies| Store
    Source -->|Stores scripts & stylesheets| Store
    Trace -->|Streams trace events| Store
    Snapshot -->|Dumps DOM, HTML, Screenshot, Storage| Store
    
    Store -->|Generates SHA-256 integrity map| Manifest[manifest.json]
```

---

## Execution Flow & Lifecycle

The sequence below outlines the progression of a forensic capture from initial CLI invocation to cleanup and manifest serialization:

```mermaid
sequenceDiagram
    autonumber
    actor User as User/CLI
    participant Session as Session Coordinator
    participant Browser as Browser Manager
    participant Targets as Target Manager
    participant Network as Network Capture
    participant Sources as Source Capture
    participant Snapshot as Snapshot Module
    participant Store as Artifact Store

    User->>Session: Run Capture (URL, Options)
    activate Session
    Session->>Store: Initialize capture directory
    Session->>Browser: Connect (Auto-Discover Port / Launch Browser)
    Browser-->>Session: Browser Connection Endpoint
    Session->>Targets: Enable Target Auto-Attach
    Targets->>Browser: Set Discover & Auto-Attach (CDP)
    
    Note over Session, Targets: Register real-time event capture streams
    Session->>Network: Hook Network events (CDP Network.*)
    Session->>Sources: Hook Script/Style events (CDP Debugger.*, CSS.*)
    
    Session->>Targets: Navigate to URL
    activate Targets
    Targets->>Browser: Create Page Target & Navigate
    deactivate Targets

    Note over Session, Store: Capture Window (Interactive Session / Timer Duration)<br/>Intercepts network requests, responses, WebSocket frames, console APIs, scripts, styles

    Network->>Store: Stream Events (JSONL) & Save Bodies (Content-Addressable)
    Sources->>Store: Save JS/CSS Sources (SHA-256 hashed)

    User->>Session: Timeout OR SIGINT/SIGTERM
    
    Note over Session, Snapshot: Terminal Snapshot Phase
    Session->>Snapshot: Capture DOM Snapshot, MHTML, HTML, Screenshot
    Snapshot->>Store: Save snapshot artifacts
    Session->>Snapshot: Capture Storage (Cookies, LocalStorage, Cache, IndexedDB inventory)
    Snapshot->>Store: Save storage artifacts
    
    Session->>Network: Drain pending body downloads
    Session->>Sources: Drain pending script downloads
    
    Session->>Store: Finalize (Compile manifest.json with SHA-256)
    Session->>Browser: Close Browser Connection
    deactivate Session
    Session-->>User: Output summary of captured counts
```

---

## Getting Started

### Prerequisites

You must have [Bun](https://bun.sh) installed on your system.

### Installation

Clone the repository and install the dependencies:

```bash
bun install
```

---

## Usage

Run a forensic capture by providing a target URL:

```bash
bun run src/cli.ts 'https://example.com'
```

### Options

| Flag | Argument | Description | Default |
| :--- | :--- | :--- | :--- |
| `--app` | `Chrome \| Chromium \| Brave \| Edge \| Helium` | Selects a browser to discover and run. | `Chrome` |
| `--app-path` | `<path>` | Launch an explicit Chromium-compatible executable. | *Auto-discovered* |
| `--cdp` | `<endpoint>` | Attach to an existing CDP HTTP/WS endpoint (e.g. `http://127.0.0.1:9222`). | *None* |
| `--launch` | *None* | Force launching a new browser instance instead of auto-attaching. | `false` |
| `--out` | `<directory>` | Target directory for captured artifacts. | `./artifacts` |
| `--duration` | `<seconds>` | Set maximum duration of the capture window. | `30` |
| `--interactive` | *None* | Runs indefinitely until terminated via `SIGINT` (`Ctrl+C`) or `SIGTERM`. | `false` |
| `--user-data-dir` | `<path>` | Directory path to a persistent Chromium profile (preserves cookies/sessions). | *Temporary Profile* |
| `--headless` | *None* | Runs the browser process in headless mode. | `false` |
| `--no-trace` | *None* | Disables the raw Chrome performance tracing capture. | `false` |

---

### Command Examples

#### 1. Interactive Capture using Helium
Launches the Helium browser, opens the target URL, and captures all activity until manually stopped:
```bash
bun run src/cli.ts 'https://example.com' --app=Helium --interactive
```

#### 2. Headless Mode with Custom Profile
Launches Brave headlessly, using a specific profile to capture traffic with existing authentication states:
```bash
bun run src/cli.ts 'https://example.com' --app=Brave --headless --user-data-dir="$HOME/.cdp-profiles/brave-session"
```

#### 3. Attaching to an Existing Session
Connects to an already running Chromium instance started with `--remote-debugging-port=9222`. This captures traffic within an ongoing user session without opening a new window:
```bash
bun run src/cli.ts 'https://example.com' --cdp=http://127.0.0.1:9222 --interactive
```

*Note: To make an external browser process attachable, launch it with remote debugging enabled:*
```bash
# Example for macOS with Microsoft Edge:
"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" --remote-debugging-port=9222
```

---

## Output Artifact Directory Structure

Captured forensic files are output into `./artifacts/<timestamp>-<host>/` with the following organization:

```text
├── artifacts/<timestamp>-<host>/
│   ├── manifest.json                  # Capture summary, count statistics, and SHA-256 file hashes
│   ├── warnings.jsonl                 # Log of errors encountered during capture
│   ├── browser/
│   │   ├── version.json               # Browser version and user-agent metadata
│   │   ├── launch.json                # Executable path and CLI args used during launch
│   │   ├── stdout.jsonl               # Standard output from the browser process
│   │   └── stderr.jsonl               # Standard error from the browser process
│   ├── events/
│   │   ├── browser.jsonl              # Raw browser-level CDP events
│   │   └── <session-id>.jsonl         # Raw CDP events per target tab, frame, or worker
│   ├── targets/
│   │   ├── graph.jsonl                # Order and hierarchy of attached targets
│   │   ├── initial.json               # Active targets discovered at connection
│   │   └── final.json                 # Active targets remaining at session end
│   ├── network/
│   │   ├── requests.jsonl             # Request metadata (URLs, headers, initiators, POST payloads)
│   │   ├── responses.jsonl            # Response metadata (status, response headers, MIME types)
│   │   ├── extra-info.jsonl           # Network.requestWillBeSentExtraInfo events
│   │   ├── websockets.jsonl           # WebSocket connections and frame logs
│   │   ├── event-source.jsonl         # Server-Sent Event (SSE) message logs
│   │   ├── failures.jsonl             # Failed network request logs
│   │   ├── body-map.jsonl             # Index linking request IDs to content-addressed body files
│   │   └── bodies/
│   │       └── <sha256-hash>.<ext>    # Content-addressed response body binaries
│   ├── sources/
│   │   ├── scripts.jsonl              # Script parsing events (Debugger.scriptParsed)
│   │   ├── stylesheets.jsonl          # Style sheet loading events (CSS.styleSheetAdded)
│   │   ├── scripts/
│   │   │   └── <sha256-hash>.js       # Content-addressed javascript source files
│   │   └── styles/
│   │       └── <sha256-hash>.css      # Content-addressed stylesheet files
│   ├── page/
│   │   ├── dom-snapshot.json          # DOMSnapshot.captureSnapshot structure
│   │   ├── primary-target.json        # Details of the main target page
│   │   ├── page.html                  # Serialized HTML markup at termination
│   │   ├── page.mhtml                 # Complete MHTML archive
│   │   ├── screenshot.png             # Full-page screenshot at termination
│   │   ├── accessibility.json         # Complete accessibility (AXTree) snapshot
│   │   ├── layout.json                # Layout and viewport metrics
│   │   ├── navigation-history.json    # History items in target page session
│   │   ├── frame-tree.json            # Frame hierarchy tree
│   │   ├── resource-tree.json         # Resource dependency tree
│   │   └── performance.json           # Page runtime performance indicators
│   ├── storage/
│   │   ├── cookies.json               # Browser cookies active for the domain
│   │   └── origin.json                # localStorage, sessionStorage, IndexedDB databases
│   └── trace/
│       ├── events.jsonl               # Performance and rendering tracing events
│       └── complete.json              # Tracing completion status and metadata
```

---

## Technical Details

### Browser & Profile Resolution
Executable locations and profile storage paths vary across systems. `cdp-sniper` implements deterministic path resolution:
* **macOS**: Looks inside system `/Applications/` and user `~/Applications/` paths.
* **Linux**: Checks standard directories like `/usr/bin/` and fallbacks to active path environment lookup.
* **Windows**: References system registry-equivalent environment paths including `%PROGRAMFILES%`, `%PROGRAMFILES(X86)%`, and `%LOCALAPPDATA%`.

### Target Auto-Attachment
To ensure subframes and workers are captured, the engine executes:
1. `Target.setDiscoverTargets` to track overall target lifecycle.
2. `Target.setAutoAttach` with `flatten: true` to auto-establish CDP sessions on nested execution scopes.
3. Enabling specific domains (`Runtime`, `Debugger`, `Network`, `Log`, `Performance`, `Security`, `Page`, `DOM`, `CSS`, `ServiceWorker`) on each new target session immediately upon creation.

### Content-Addressable Storage (CAS)
Response bodies and javascript scripts are stored under the hash of their content. If multiple requests retrieve the identical payload, it is stored exactly once, referencing the hash key. This preserves disk space and simplifies downstream static code analysis.

---

## Development and Verification

Run tests to verify command arguments and OS environment expansion:
```bash
bun test
```

Perform type checking using TypeScript compiler:
```bash
bun run typecheck
```
