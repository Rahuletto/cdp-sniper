import { buildMatrixPlan, loadPeerAccount, runAuthz } from './authz/matrix'
import { printableCandidate, scanCapture } from './authz/inventory'
import { compileCustomPattern, type IdentifierPattern } from './authz/patterns'

const HELP = `Usage: ccdp-authz <capture-directory> <command> [options]

Object-level (IDOR/BOLA) authorization differential for a Battleship capture.
The captured session is treated as the owner baseline. Dry-run is the default;
execution is an active, outside-browser authorization check and is heavily guarded.
One representative hop per endpoint group is probed; duplicate hops are consolidated.

Commands:
  inventory      Regex-scan the capture for candidate object-ID endpoints (read-only, dry-run)
  matrix         Build the dual-identity differential probe matrix (dry-run, no requests)
  run            Execute the matrix and classify owner vs peer/unauthenticated responses

Options:
  --hop=<hopId>              Restrict inventory/matrix to a single captured request
  --allow-mutations          Include PUT/POST/PATCH/DELETE endpoints in probes
  --account=<file>           JSON file with a peer (second) account: { "name": "", "headers": {}, "cookie": "" }
  --swap-id=<value>          Peer-supplied object reference to swap into GET URLs and JSON request
                             bodies of mutations (horizontal IDOR/BOLA). Skipped if no reference is found.
  --target=<group>           Restrict run to a specific endpoint group (repeatable)
  --pattern=<regex>          Extra object-reference regex (repeatable). Use (?<id>...) to select just the id.
  --execute                  Send requests for the authorization differential
  --allow-origin=<origin>     Exact origin allowlist. Required with --execute.
  --acknowledge-side-effects  Required acknowledgement that probes can mutate server state
  -h, --help                 Show help
`

type AuthzCommand = 'inventory' | 'matrix' | 'run'

function flagValue(args: string[], name: string): string | undefined {
  return args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
}

export async function authzMain(args = process.argv.slice(2)): Promise<void> {
  if (args.includes('-h') || args.includes('--help')) { process.stdout.write(HELP); return }
  const positionals = args.filter((arg) => !arg.startsWith('--'))
  if (positionals.length < 2) throw new Error(HELP)
  const [capture, rawCommand] = positionals
  const captureDir = capture!
  const command = rawCommand as AuthzCommand
  if (!['inventory', 'matrix', 'run'].includes(command)) throw new Error(`Unknown authz command: ${command}\n\n${HELP}`)

  const hop = flagValue(args, 'hop')
  const accountFile = flagValue(args, 'account')
  const swap = flagValue(args, 'swap-id')
  const targets = args.filter((arg) => arg.startsWith('--target=')).map((arg) => arg.slice('--target='.length))
  const allowMutations = args.includes('--allow-mutations')
  const customPatterns: IdentifierPattern[] = args
    .filter((arg) => arg.startsWith('--pattern='))
    .map((arg, index) => compileCustomPattern(arg.slice('--pattern='.length), `custom${index + 1}`))

  if (command === 'inventory') {
    const result = await scanCapture(captureDir, customPatterns)
    const rows = hop
      ? result.candidates.filter((candidate) => candidate.hopId === hop)
      : result.candidates
    process.stdout.write(`${JSON.stringify({
      capture: result.capture,
      scanned: result.scanned,
      candidates: result.candidates.length,
      rows: rows.map(printableCandidate),
    }, null, 2)}\n`)
    return
  }

  if (command === 'matrix') {
    const plan = await buildMatrixPlan(captureDir, { allowMutations, patterns: customPatterns })
    const endpoints = hop ? plan.endpoints.filter((endpoint) => endpoint.hopId === hop) : plan.endpoints
    process.stdout.write(`${JSON.stringify({ ...plan, endpoints }, null, 2)}\n`)
    return
  }

  if (command === 'run') {
    if (!args.includes('--execute')) throw new Error('authz run requires --execute')
    if (!args.includes('--acknowledge-side-effects')) throw new Error('authz run requires --acknowledge-side-effects')
    const allowOrigin = flagValue(args, 'allow-origin')
    if (!allowOrigin) throw new Error('authz run requires --allow-origin=<origin>')
    if (!accountFile) throw new Error('authz run requires --account=<file> with a peer identity for the differential check')
    const peerAccount = await loadPeerAccount(accountFile)
    if (!peerAccount) throw new Error(`Could not load peer account from ${accountFile}`)
    const result = await runAuthz(captureDir, {
      allowOrigin,
      acknowledgeSideEffects: true,
      peerAccount,
      ...(swap ? { swapObjectValue: swap } : {}),
      allowMutations,
      ...(targets.length > 0 ? { targets } : {}),
      patterns: customPatterns,
    })
    process.stdout.write(`${JSON.stringify({
      capture: result.capture,
      origin: result.origin,
      tested: result.tested,
      skipped: result.skipped,
      summary: result.summary,
      findings: result.findings,
      notice: 'Verdicts are differential signals for further review, not a substitute for manual authorization testing.',
    }, null, 2)}\n`)
    return
  }
}