# Battleship 🚢

Unified, agent-centric recon, traffic capture, dataset processing, and context engine designed for AI coding agents (**OpenCode**, **Cursor**, **Antigravity**).

---

## 🎯 Purpose

Battleship consolidates fragmentation across browser traffic capture, dataset normalization, replay testing, and context feeding into a single, clean CLI suite.

---

## 🚀 Quick Start & CLI Subcommands

```bash
# 1. Capture browser sessions, CDP networks, and API traffic
bun run src/cli.ts capture 'https://target.app' --interactive

# 2. Bounded inspection of captured traffic (no huge prompt window dumps)
bun run src/cli.ts query artifacts/<capture_dir> requests --method=POST

# 3. Replay HTTP endpoints deterministically
bun run src/cli.ts replay artifacts/<capture_dir> <hop-id>

# 4. IDOR/BOLA authorization differential (dry-run by default)
bun run src/cli.ts authz artifacts/<capture_dir> inventory   # regex-scan for object-ID endpoints
bun run src/cli.ts authz artifacts/<capture_dir> matrix      # build the dual-identity probe plan

# Scan with your own object-reference regexes (repeatable)
bun run src/cli.ts authz artifacts/<capture_dir> inventory \
  --pattern='project-(?<id>\d+)' \
  --pattern='/[0-9a-f]{12}/i'

# 5. Normalize JSON raw exports to CSV datasets
bun run src/cli.ts process ./raw_data ./processed_csvs

# 6. Pack structured AGENTS.md context for OpenCode / LLM agents
bun run src/cli.ts feed ./target_dir ./AGENTS.md
```

### Authorized `authz run` (active differential)

`authz run` sends real requests outside the browser and is guarded like replay. It never runs
without an explicit allowlist, side-effect acknowledgement, and a peer identity:

```bash
bun run src/cli.ts authz artifacts/<capture_dir> run \
  --account=./attacker.json \
  --swap-id=1002 \
  --allow-origin=https://api.example.com \
  --execute \
  --acknowledge-side-effects
```

`attacker.json`: `{ "name": "peer-user", "headers": { "Authorization": "Bearer <token>" }, "cookie": "" }`

- `--pattern=<regex>` appends your own object-reference regexes (repeatable) to the built-in identifier set
  (UUID, Mongo/hex, SHA, numeric, slug). Use a named group `(?<id>...)` to select just the id portion.
- `--swap-id=<value>` substitutes a peer-supplied object reference into GET probes for the horizontal IDOR check.
- `--target=<group>` restricts a run to matching endpoint groups; `--allow-mutations` includes write endpoints.

Only probe what you are explicitly authorized to test. Verdicts (`leak`, `possible`, `forbidden`)
are differential signals for manual review — the tool never asserts a finding on its own.

---

## 📁 Repository Structure

```text
battleship/
├── src/
│   ├── cli.ts              # Main Battleship entrypoint dispatcher
│   ├── process-command.ts  # Dataset normalizer & JSON -> CSV exporter
│   ├── feed-command.ts     # OpenCode context packager & prompt builder
│   ├── query-command.ts    # Bounded query interface for agent context
│   ├── replay-command.ts   # Declarative HTTP replay engine
│   ├── authz-command.ts    # IDOR/BOLA authorization differential CLI
│   ├── authz/              # Object-reference regex scan + dual-identity diff engine
│   ├── session.ts          # CDP session runner
│   └── cdp.ts              # Chrome DevTools Protocol client interface
├── artifacts/              # Recorded captures and traffic logs
└── package.json
```

---

## 🤖 Agent Integration (OpenCode / Cursor / Antigravity)

Agents should execute `bun run src/cli.ts feed <target_dir>` to generate or update `AGENTS.md` context anchors before proceeding with codebase modifications.
