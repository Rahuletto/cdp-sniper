# OS-Agnostic Browser Launch Design

## Goal

Make browser selection and profile discovery predictable on macOS, Linux, and Windows. Chrome becomes default browser whenever launch mode has no explicit `--app`; `--cdp` and `--app-path` remain authoritative.

## Command behavior

- `cdp-scavenge <url>` launches or attaches to Google Chrome by default.
- `--app=<name>` selects Chrome, Chromium, Brave, Edge, or Helium explicitly.
- `--app-path=<path>` bypasses named-browser discovery.
- `--cdp=<endpoint>` bypasses all browser launch and profile discovery.
- The parser materializes `app: 'Chrome'` only when neither `--cdp` nor `--app-path` is present.
- Existing option-conflict validation remains unchanged.

## Platform resolution

`browser.ts` owns platform-specific executable and profile candidates. Public pure helpers accept a platform and environment object so macOS, Linux, and Windows behavior can be tested on any host OS.

- macOS checks system and user application bundles.
- Linux checks common distro-installed executables and then command names resolved through `PATH`.
- Windows checks machine-wide and per-user installations using `%PROGRAMFILES%`, `%PROGRAMFILES(X86)%`, and `%LOCALAPPDATA%`.
- Unknown Node platforms use portable command-name fallbacks from `PATH`.
- Missing environment variables omit their dependent candidates instead of returning unresolved `%NAME%` paths.
- Candidate order remains deterministic and duplicates are removed.

Default profile candidates follow browser-native locations for the selected platform. Home resolution uses `HOME` on Unix-like systems and `USERPROFILE` or `HOMEDRIVE` plus `HOMEPATH` on Windows. Profile discovery receives the same explicit platform/environment inputs as executable discovery.

## Compatibility and errors

Supported browser names and `--app-path` behavior remain unchanged. Executable-not-found and unsupported-app errors continue to name the requested browser and recovery flags. Browser spawning and CDP connection logic remain unchanged after resolution.

## Documentation and verification

Help text and README state Chrome default and show portable invocations. Unit tests cover parser defaults and overrides, executable candidate ordering, environment expansion, profile candidates, unknown-platform fallback, and existing endpoint parsing. `bun test`, `bun run typecheck`, and `bun run src/cli.ts --help` form final verification.
