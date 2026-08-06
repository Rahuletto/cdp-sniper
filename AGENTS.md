# AGENTS.md

Project context for AI coding agents (OpenCode, Cursor, Antigravity) working in this repository.

## What this is

Battleship is a Bun/TypeScript CLI for agent-centric recon: it captures Chromium browser/CDP
traffic into an artifact directory, inspects it in bounded redacted slices, replays HTTP exchanges
deterministically, and runs a guarded object-level authorization (IDOR/BOLA) differential. It is a
**dual-use security tool**; all active commands are dry-run by default and gated behind explicit
authorization/scope flags. Preserve those guards.

## Commands (the product surface)

- `bun run src/cli.ts capture <url> [--interactive --out=... --cdp=... --headless --snapshots ...]`
- `bun run src/cli.ts query <capture> summary|requests|exchange|body|scripts|source|leads|actions`
- `bun run src/cli.ts replay <capture> <hop-id> [--execute --allow-origin=<o> --acknowledge-side-effects --include-credentials]`
- `bun run src/cli.ts authz <capture> inventory|matrix|run [--pattern=... --swap-id=... --account=... --allow-mutations ...]`
- `bun run src/cli.ts process <input-dir> [output-dir]`
- `bun run src/cli.ts feed <target-dir> [out-file]`

## Build / test / verify (always run before claiming done)

```bash
bun test              # unit tests (bun:test)
bun run typecheck     # tsc --noEmit  (must pass)
bun run check         # test + typecheck + packaged-CLI smoke test
```

## Code layout

- `src/cli.ts` dispatches subcommands; each has a `*-command.ts` CLI layer over a pure engine.
- `src/args.ts` parses `capture` flags; `src/session.ts` runs the CDP session.
- `src/network-capture.ts` builds the request ledger and persists content-addressed bodies.
- `src/query.ts` is the bounded/redacted read layer (`query-command.ts` wraps it).
- `src/replay.ts` is the safe HTTP replay engine (origin allowlist + side-effect acknowledgement).
- `src/authz/` is the IDOR/BOLA subsystem:
  - `patterns.ts` — identifier regexes + `compileCustomPattern()` for user-supplied regexes
  - `inventory.ts` — scans captures for object-ID endpoints
  - `differential.ts` — status/schema/data-hash verdict engine (`leak`/`possible`/`forbidden`/`ambiguous`)
  - `matrix.ts` — dual-identity probe plan builder + guarded runner
- `src/artifact-store.ts` writes the capture (content-addressed files, JSONL append chains, manifest).
- `scripts/build.ts` bundles `dist/`; `scripts/test-package.ts` smoke-tests the packed CLI.

## Conventions & invariants (do not break)

- **No code comments** unless the user asks for them.
- `tsconfig` enables `exactOptionalPropertyTypes`: use conditional spreads `...(cond ? { k: v } : {})`
  instead of setting `undefined` into optional fields.
- Dry-run is the default everywhere; active paths (`replay --execute`, `authz run`) require an exact
  `--allow-origin`, `--acknowledge-side-effects`, and (for authz) a peer identity file.
- Secrets are redacted by default in CLI output; `--include-sensitive` is the explicit opt-out.
- `hopId` (e.g. `session:requestId:hopIndex`) is the stable identity for requests — `requestId` alone
  is not (redirect hops share a CDP requestId).
- Body files are content-addressed (SHA-256 path); replay verifies path/hash/bytes before sending.
- Paths from captures are validated against traversal (`..`, absolute, symlink) before reading.

## Testing expectations

- New features need `test/*.test.ts` coverage (bun:test, no external test framework).
- `test-package.ts` exercises the **packed** CLI and asserts outputs stay redacted; keep it updated
  when commands or flags change.

## Safety reminders

- Only test systems the operator is authorized to test; never drop the authz/replay guards.
- Captured artifacts may contain credentials/PII; do not echo them into prompts or logs.
