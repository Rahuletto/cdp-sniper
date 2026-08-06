import { resolve } from 'node:path'
import type { CliOptions } from './types'

const HELP = `Usage: cdp-scavenge <url> [options]

Raw CDP capture for Chromium-family browsers.

Options:
  --app=<name>              Launch app (default: Chrome; also Chromium, Brave, Edge, Helium)
  --app-path=<path>         Launch explicit Chromium-compatible executable
  --cdp=<endpoint>          Attach to CDP HTTP/WS endpoint or port
  --launch                  Force new browser instead of auto-attach
  --out=<directory>         Artifact parent directory (default: ./artifacts)
  --duration=<seconds>      Capture window (default: 30)
  --interactive             Capture until SIGINT or SIGTERM
  --user-data-dir=<path>    Persistent Chromium profile directory
  --headless                Launch headless
  --no-trace                Disable Chrome tracing
  --snapshots               Capture heavy DOM, MHTML, screenshot, AX and layout artifacts
  --fetch-source-maps       Actively download referenced source maps with browser credentials
  -h, --help                Show help
`

export class HelpRequested extends Error {
  constructor() {
    super(HELP)
  }
}

const valueFlags = new Set(['app', 'app-path', 'cdp', 'out', 'duration', 'user-data-dir'])
const booleanFlags = new Set(['interactive', 'headless', 'no-trace', 'snapshots', 'fetch-source-maps', 'launch'])

export function helpText(): string {
  return HELP
}

export function parseArgs(argv: string[]): CliOptions {
  const positionals: string[] = []
  const flags = new Map<string, string | true>()

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (token === '-h' || token === '--help') throw new HelpRequested()
    if (!token.startsWith('--')) {
      positionals.push(token)
      continue
    }

    const separator = token.indexOf('=')
    const key = token.slice(2, separator === -1 ? undefined : separator)
    if (!valueFlags.has(key) && !booleanFlags.has(key)) throw new Error(`Unknown option: --${key}`)
    if (booleanFlags.has(key)) {
      if (separator !== -1) throw new Error(`--${key} does not accept a value`)
      flags.set(key, true)
      continue
    }

    const value = separator === -1 ? argv[++index] : token.slice(separator + 1)
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`)
    flags.set(key, value)
  }

  if (positionals.length !== 1) throw new Error('Exactly one URL is required')
  const app = flags.get('app') as string | undefined
  const appPath = flags.get('app-path') as string | undefined
  const cdp = flags.get('cdp') as string | undefined
  if (cdp && (app || appPath)) throw new Error('Choose either --cdp or browser launch options')
  if (app && appPath) throw new Error('Choose either --app or --app-path')
  const selectedApp = app ?? (!cdp && !appPath ? 'Chrome' : undefined)

  let url: string
  try {
    url = new URL(positionals[0]!).href
  } catch {
    throw new Error(`Invalid URL: ${positionals[0]}`)
  }

  const rawDuration = (flags.get('duration') as string | undefined) ?? '30'
  const durationSeconds = Number(rawDuration)
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('--duration must be a positive number of seconds')
  }

  return {
    url,
    ...(selectedApp ? { app: selectedApp } : {}),
    ...(appPath ? { appPath: resolve(appPath) } : {}),
    ...(cdp ? { cdp } : {}),
    out: (flags.get('out') as string | undefined) ?? './artifacts',
    durationMs: durationSeconds * 1_000,
    interactive: flags.has('interactive'),
    ...(flags.has('user-data-dir')
      ? { userDataDir: resolve(flags.get('user-data-dir') as string) }
      : {}),
    headless: flags.has('headless'),
    trace: !flags.has('no-trace'),
    snapshots: flags.has('snapshots'),
    fetchSourceMaps: flags.has('fetch-source-maps'),
    launch: flags.has('launch'),
  }
}
