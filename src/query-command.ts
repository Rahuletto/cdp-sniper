import { actions, body, captureSummary, exchange, leads, requests, scripts, source } from './query'

const HELP = `Usage: cdp-query <capture-directory> <command> [arguments] [options]

Read bounded slices from a cdp-scavenge capture. Output is JSON.

Commands:
  summary
  requests                    --hop=<id> --method=<method> --status=<code> --host=<host>
                              --url-contains=<text> --body-status=<state> [--include-sensitive]
  exchange <hop-id>           [--include-sensitive]
  body <hop-id>               [--request] [--offset=<n>] [--max-bytes=<n>]
  scripts                     [--script-id=<id>] [--url-contains=<text>]
  source <script-id-or-path>  [--offset=<n>] [--max-bytes=<n>]
  leads <name>                endpoints | dependencies | routes | signals | trace
  actions                     [--navigations] [--type=<type>]

Paging options for list commands: --limit=<1-500> --offset=<n>
Sensitive URL/header values are redacted unless --include-sensitive is explicit.
Body/source slices are capped at 1 MiB per call.
`

const COMMAND_FLAGS: Record<string, Set<string>> = {
  summary: new Set(),
  requests: new Set(['hop', 'method', 'status', 'host', 'url-contains', 'body-status', 'include-sensitive', 'limit', 'offset']),
  exchange: new Set(['include-sensitive']),
  body: new Set(['request', 'offset', 'max-bytes']),
  scripts: new Set(['script-id', 'url-contains', 'limit', 'offset']),
  source: new Set(['offset', 'max-bytes']),
  leads: new Set(['limit', 'offset']),
  actions: new Set(['navigations', 'type', 'limit', 'offset']),
}
const BOOLEAN_FLAGS = new Set(['include-sensitive', 'request', 'navigations'])

function validate(command: string, args: string[], positionalCount: number): void {
  const allowed = COMMAND_FLAGS[command]
  if (!allowed) throw new Error(`Unknown query command: ${command}`)
  const expectedPositionals = ['exchange', 'body', 'source', 'leads'].includes(command) ? 3 : 2
  if (positionalCount !== expectedPositionals) throw new Error(`Invalid arguments for ${command}\n\n${HELP}`)
  const seen = new Set<string>()
  for (const argument of args.filter((value) => value.startsWith('--'))) {
    const separator = argument.indexOf('=')
    const name = argument.slice(2, separator === -1 ? undefined : separator)
    if (!allowed.has(name)) throw new Error(`Unknown option for ${command}: --${name}`)
    if (seen.has(name)) throw new Error(`Duplicate option: --${name}`)
    seen.add(name)
    if (BOOLEAN_FLAGS.has(name) && separator !== -1) throw new Error(`--${name} does not accept a value`)
    if (!BOOLEAN_FLAGS.has(name) && (separator === -1 || separator === argument.length - 1)) throw new Error(`--${name} requires a value`)
  }
}

function flag(args: string[], name: string): string | undefined {
  return args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
}

function numberFlag(args: string[], name: string): number | undefined {
  const value = flag(args, name)
  if (value === undefined) return undefined
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new Error(`--${name} must be an integer`)
  return number
}

function paging(args: string[]): { limit?: number; offset?: number } {
  const limit = numberFlag(args, 'limit')
  const offset = numberFlag(args, 'offset')
  return { ...(limit === undefined ? {} : { limit }), ...(offset === undefined ? {} : { offset }) }
}

export async function queryMain(argv = process.argv.slice(2)): Promise<void> {
  if (argv.includes('-h') || argv.includes('--help')) { process.stdout.write(HELP); return }
  const positionals = argv.filter((arg) => !arg.startsWith('--'))
  if (positionals.length < 2) throw new Error(HELP)
  const [capture, command, argument] = positionals
  validate(command!, argv, positionals.length)
  let result: unknown
  if (command === 'summary') result = await captureSummary(capture!)
  else if (command === 'requests') {
    const hopId = flag(argv, 'hop')
    const method = flag(argv, 'method')
    const status = numberFlag(argv, 'status')
    const host = flag(argv, 'host')
    const urlContains = flag(argv, 'url-contains')
    const bodyStatus = flag(argv, 'body-status')
    result = await requests(capture!, {
      ...paging(argv),
      ...(hopId === undefined ? {} : { hopId }),
      ...(method === undefined ? {} : { method }),
      ...(status === undefined ? {} : { status }),
      ...(host === undefined ? {} : { host }),
      ...(urlContains === undefined ? {} : { urlContains }),
      ...(bodyStatus === undefined ? {} : { bodyStatus }),
      includeSensitive: argv.includes('--include-sensitive'),
    })
  }
  else if (command === 'exchange' && argument) result = await exchange(capture!, argument, argv.includes('--include-sensitive'))
  else if (command === 'body' && argument) {
    const offset = numberFlag(argv, 'offset')
    const maxBytes = numberFlag(argv, 'max-bytes')
    result = await body(capture!, argument, {
      request: argv.includes('--request'),
      ...(offset === undefined ? {} : { offset }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
    })
  } else if (command === 'scripts') {
    const scriptId = flag(argv, 'script-id')
    const urlContains = flag(argv, 'url-contains')
    result = await scripts(capture!, {
      ...paging(argv),
      ...(scriptId === undefined ? {} : { scriptId }),
      ...(urlContains === undefined ? {} : { urlContains }),
    })
  } else if (command === 'source' && argument) {
    const offset = numberFlag(argv, 'offset')
    const maxBytes = numberFlag(argv, 'max-bytes')
    result = await source(capture!, argument, {
      ...(offset === undefined ? {} : { offset }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
    })
  }
  else if (command === 'leads' && argument) result = await leads(capture!, argument, paging(argv))
  else if (command === 'actions') {
    const type = flag(argv, 'type')
    result = await actions(capture!, {
      ...paging(argv), navigations: argv.includes('--navigations'), ...(type === undefined ? {} : { type }),
    })
  }
  else throw new Error(`Unknown or incomplete query command: ${command}\n\n${HELP}`)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}
