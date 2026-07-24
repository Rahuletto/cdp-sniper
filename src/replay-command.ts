import { executeReplay, loadReplayPlan, printableReplayPlan } from './replay'

const HELP = `Usage: cdp-replay <capture-directory> <hop-id> [options]

Builds a dry-run plan by default. Execution sends a new HTTP request outside the browser.

Options:
  --execute                     Send the request
  --allow-origin=<origin>       Required exact origin allowlist for execution
  --acknowledge-side-effects    Required acknowledgement that replay can mutate server state
  --include-credentials         Include captured authorization, cookie, and API-key headers
  -h, --help                    Show help
`

export async function replayMain(args = process.argv.slice(2)): Promise<void> {
  if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(HELP)
    return
  }
  const positionals = args.filter((arg) => !arg.startsWith('--'))
  if (positionals.length !== 2) throw new Error(HELP)
  const known = new Set(['--execute', '--acknowledge-side-effects', '--include-credentials'])
  const unknown = args.filter((arg) => arg.startsWith('--') && !known.has(arg) && !arg.startsWith('--allow-origin='))
  if (unknown.length > 0) throw new Error(`Unknown option: ${unknown[0]}\n\n${HELP}`)
  const plan = await loadReplayPlan(positionals[0]!, positionals[1]!)
  if (!args.includes('--execute')) {
    process.stdout.write(`${JSON.stringify(printableReplayPlan(plan), null, 2)}\n`)
  } else {
    const allowOrigin = args.find((arg) => arg.startsWith('--allow-origin='))?.slice('--allow-origin='.length)
    if (!allowOrigin) throw new Error('--execute requires --allow-origin=<origin>')
    const result = await executeReplay(positionals[0]!, plan, {
      allowOrigin,
      includeCredentials: args.includes('--include-credentials'),
      acknowledgeSideEffects: args.includes('--acknowledge-side-effects'),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  }
}
