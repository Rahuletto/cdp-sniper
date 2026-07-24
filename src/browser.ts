import CDP from 'chrome-remote-interface'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, posix, win32 } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ArtifactStore } from './artifact-store'
import type { CliOptions } from './types'

export interface DevToolsEndpoint {
  port: number
  path: string
}

export interface CdpAddress {
  host?: string
  port?: number
  secure?: boolean
  websocket?: string
}

export interface BrowserConnection {
  client: CDP.Client
  endpoint: string
  launched: boolean
  executable?: string
  close(): Promise<void>
}

const APP_CANDIDATES: Record<string, Partial<Record<NodeJS.Platform | 'default', string[]>>> = {
  helium: {
    darwin: [
      '/Applications/Helium.app/Contents/MacOS/Helium',
      '/Applications/Helium.app/Contents/MacOS/helium',
      '~/Applications/Helium.app/Contents/MacOS/Helium',
      '~/Applications/Helium.app/Contents/MacOS/helium',
    ],
    linux: ['/usr/bin/helium', '/usr/local/bin/helium'],
    win32: ['%LOCALAPPDATA%\\Helium\\Application\\helium.exe'],
    default: ['helium'],
  },
  chrome: {
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ],
    linux: [
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/google-chrome',
    ],
    win32: [
      '%PROGRAMFILES%\\Google\\Chrome\\Application\\chrome.exe',
      '%PROGRAMFILES(X86)%\\Google\\Chrome\\Application\\chrome.exe',
      '%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe',
    ],
    default: ['google-chrome', 'chrome'],
  },
  chromium: {
    darwin: [
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '~/Applications/Chromium.app/Contents/MacOS/Chromium',
    ],
    linux: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
    win32: [
      '%PROGRAMFILES%\\Chromium\\Application\\chrome.exe',
      '%PROGRAMFILES(X86)%\\Chromium\\Application\\chrome.exe',
      '%LOCALAPPDATA%\\Chromium\\Application\\chrome.exe',
    ],
    default: ['chromium'],
  },
  brave: {
    darwin: [
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '~/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ],
    linux: ['/usr/bin/brave-browser', '/usr/bin/brave', '/opt/brave.com/brave/brave-browser'],
    win32: [
      '%PROGRAMFILES%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      '%PROGRAMFILES(X86)%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      '%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    ],
    default: ['brave-browser', 'brave'],
  },
  edge: {
    darwin: [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '~/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ],
    linux: [
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/opt/microsoft/msedge/msedge',
    ],
    win32: [
      '%PROGRAMFILES%\\Microsoft\\Edge\\Application\\msedge.exe',
      '%PROGRAMFILES(X86)%\\Microsoft\\Edge\\Application\\msedge.exe',
      '%LOCALAPPDATA%\\Microsoft\\Edge\\Application\\msedge.exe',
    ],
    default: ['microsoft-edge', 'msedge'],
  },
}

function environmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const matchingKey = Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase())
  return matchingKey ? env[matchingKey] : undefined
}

function platformHome(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | undefined {
  if (platform !== 'win32') return environmentValue(env, 'HOME')
  const profile = environmentValue(env, 'USERPROFILE')
  if (profile) return profile
  const drive = environmentValue(env, 'HOMEDRIVE')
  const path = environmentValue(env, 'HOMEPATH')
  return drive && path ? `${drive}${path}` : undefined
}

function expandEnvironment(
  candidate: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | undefined {
  let expanded = candidate
  if (expanded.startsWith('~')) {
    const home = platformHome(platform, env)
    if (!home) return undefined
    expanded = `${home}${expanded.slice(1)}`
  }
  let unresolved = false
  expanded = expanded.replace(/%([^%]+)%/g, (_, name: string) => {
    const value = environmentValue(env, name)
    if (!value) unresolved = true
    return value ?? ''
  })
  return unresolved ? undefined : expanded
}

export function browserCandidates(
  app = 'Chrome',
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const normalizedApp = app.toLowerCase().replace(/\.app$/, '')
  const table = APP_CANDIDATES[normalizedApp]
  if (!table) throw new Error(`Unsupported app: ${app}. Use --app-path for custom Chromium builds.`)
  return [...new Set(
    [...(table[platform] ?? []), ...(table.default ?? [])]
      .map((candidate) => expandEnvironment(candidate, platform, env))
      .filter((candidate): candidate is string => candidate !== undefined),
  )]
}

async function executableExists(candidate: string): Promise<boolean> {
  if (candidate.includes('/') || candidate.includes('\\')) {
    try {
      await access(candidate)
      return true
    } catch {
      return false
    }
  }
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    try {
      await access(join(directory, candidate))
      return true
    } catch {}
  }
  return false
}

export async function resolveBrowserExecutable(app?: string, explicitPath?: string): Promise<string> {
  if (explicitPath) {
    if (!await executableExists(explicitPath)) throw new Error(`Browser executable not found: ${explicitPath}`)
    return explicitPath
  }
  const requested = app ?? 'Chrome'
  for (const candidate of browserCandidates(requested)) {
    if (await executableExists(candidate)) return candidate
  }
  throw new Error(`Could not find ${requested}. Pass --app-path=<executable> or --cdp=<endpoint>.`)
}

export function parseDevToolsActivePort(body: string): DevToolsEndpoint {
  const [portLine, path] = body.trim().split(/\r?\n/, 2)
  const port = Number(portLine)
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !path?.startsWith('/devtools/browser/')) {
    throw new Error('Invalid DevToolsActivePort content')
  }
  return { port, path }
}

export function normalizeCdpEndpoint(value: string): CdpAddress {
  if (/^\d+$/.test(value)) return { host: '127.0.0.1', port: Number(value) }
  if (value.startsWith('ws://') || value.startsWith('wss://')) return { websocket: value }
  const url = new URL(value.includes('://') ? value : `http://${value}`)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Unsupported CDP endpoint: ${value}`)
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
    ...(url.protocol === 'https:' ? { secure: true } : {}),
  }
}

async function waitForActivePort(
  profile: string,
  child: ChildProcess,
  signal: AbortSignal,
  timeoutMs = 15_000,
): Promise<DevToolsEndpoint> {
  const activePortFile = join(profile, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    if (child.exitCode !== null) throw new Error(`Browser exited before CDP became ready (${child.exitCode})`)
    try {
      return parseDevToolsActivePort(await readFile(activePortFile, 'utf8'))
    } catch (error) {
      lastError = error
      await sleep(100, undefined, { signal })
    }
  }
  throw new Error(`Timed out waiting for ${activePortFile}: ${String(lastError)}`)
}

async function browserWebSocket(address: CdpAddress): Promise<string> {
  if (address.websocket) return address.websocket
  const version = await CDP.Version({
    host: address.host,
    port: address.port,
    ...(address.secure ? { secure: true } : {}),
  })
  return version.webSocketDebuggerUrl
}

export function defaultProfileCandidates(
  app = 'Chrome',
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const home = platformHome(platform, env)
  const normalized = app.toLowerCase().replace(/\.app$/, '')
  const local = environmentValue(env, 'LOCALAPPDATA')
  const path = platform === 'win32' ? win32 : posix
  const roots = {
    home,
    local,
  }
  const profiles: Record<string, Partial<Record<NodeJS.Platform, Array<[keyof typeof roots, ...string[]]>>>> = {
    helium: {
      darwin: [['home', 'Library', 'Application Support', 'net.imput.helium'], ['home', 'Library', 'Application Support', 'Helium']],
      linux: [['home', '.config', 'net.imput.helium'], ['home', '.config', 'helium']],
      win32: [['local', 'net.imput.helium', 'User Data'], ['local', 'Helium', 'User Data']],
    },
    chrome: {
      darwin: [['home', 'Library', 'Application Support', 'Google', 'Chrome']],
      linux: [['home', '.config', 'google-chrome']],
      win32: [['local', 'Google', 'Chrome', 'User Data']],
    },
    chromium: {
      darwin: [['home', 'Library', 'Application Support', 'Chromium']],
      linux: [['home', '.config', 'chromium']],
      win32: [['local', 'Chromium', 'User Data']],
    },
    brave: {
      darwin: [['home', 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser']],
      linux: [['home', '.config', 'BraveSoftware', 'Brave-Browser']],
      win32: [['local', 'BraveSoftware', 'Brave-Browser', 'User Data']],
    },
    edge: {
      darwin: [['home', 'Library', 'Application Support', 'Microsoft Edge']],
      linux: [['home', '.config', 'microsoft-edge']],
      win32: [['local', 'Microsoft', 'Edge', 'User Data']],
    },
  }
  return (profiles[normalized]?.[platform] ?? []).flatMap(([rootName, ...segments]) => {
    const root = roots[rootName]
    return root ? [path.join(root, ...segments)] : []
  })
}

async function existingDefaultProfile(app: string): Promise<string | undefined> {
  for (const profile of defaultProfileCandidates(app)) {
    try { await access(profile); return profile } catch {}
  }
  return undefined
}

async function discoverExistingBrowser(options: CliOptions): Promise<string | undefined> {
  const profiles = options.userDataDir
    ? [options.userDataDir]
    : defaultProfileCandidates(options.app ?? 'Chrome')
  for (const profile of profiles) {
    try {
      const active = parseDevToolsActivePort(await readFile(join(profile, 'DevToolsActivePort'), 'utf8'))
      return `ws://127.0.0.1:${active.port}${active.path}`
    } catch {}
  }
  for (const port of [9222, 9223]) {
    try {
      return await Promise.race([
        browserWebSocket({ host: '127.0.0.1', port }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 500)),
      ])
    } catch {}
  }
  return undefined
}

async function waitForChildClose(close: Promise<void>, timeoutMs: number): Promise<boolean> {
  return Promise.race([
    close.then(() => true),
    sleep(timeoutMs).then(() => false),
  ])
}

async function terminateAndWait(child: ChildProcess, close: Promise<void>): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
  if (await waitForChildClose(close, 2_000)) return
  child.kill('SIGKILL')
  if (!await waitForChildClose(close, 2_000)) throw new Error('Browser did not close after SIGKILL')
}

export async function connectBrowser(options: CliOptions, store: ArtifactStore): Promise<BrowserConnection> {
  if (options.cdp) {
    const endpoint = await browserWebSocket(normalizeCdpEndpoint(options.cdp))
    const client = await CDP({ target: endpoint })
    return {
      client,
      endpoint,
      launched: false,
      close: () => client.close(),
    }
  }

  if (!options.launch && !options.appPath) {
    const endpoint = await discoverExistingBrowser(options)
    if (endpoint) {
      const client = await CDP({ target: endpoint })
      return { client, endpoint, launched: false, close: () => client.close() }
    }
  }

  const executable = await resolveBrowserExecutable(options.app, options.appPath)
  const appName = (options.app ?? 'Chrome').toLowerCase().replace(/\.app$/, '')
  const detectedProfile = options.userDataDir ?? await existingDefaultProfile(appName)
  const temporaryProfile = detectedProfile === undefined
  const profile = detectedProfile ?? await mkdtemp(join(tmpdir(), 'cdp-scavenge-profile-'))
  const args = [
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    'about:blank',
  ]
  if (options.userDataDir || temporaryProfile) args.splice(2, 0, `--user-data-dir=${profile}`)
  if (options.headless) args.unshift('--headless=new')
  let child: ChildProcess
  try {
    await store.writeJson('browser/launch.json', { executable, args, profile, temporaryProfile })
    child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    if (temporaryProfile) {
      try { await rm(profile, { recursive: true, force: true }) }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Browser setup failed and its temporary profile could not be removed') }
    }
    throw error
  }
  const outputWrites = new Set<Promise<void>>()
  let outputFailure: unknown
  const recordOutput = (path: string, data: unknown): void => {
    const pending = store.appendJsonl(path, { at: new Date().toISOString(), text: String(data) })
    outputWrites.add(pending)
    void pending.then(
      () => outputWrites.delete(pending),
      (error) => { outputFailure ??= error; outputWrites.delete(pending) },
    )
  }
  const stdout = (data: unknown): void => recordOutput('browser/stdout.jsonl', data)
  const stderr = (data: unknown): void => recordOutput('browser/stderr.jsonl', data)
  child.stdout?.on('data', stdout)
  child.stderr?.on('data', stderr)
  const childClose = new Promise<void>((resolve) => child.once('close', () => resolve()))
  let rejectSpawn!: (error: unknown) => void
  const spawnFailure = new Promise<never>((_, reject) => { rejectSpawn = reject })
  const childError = (error: unknown): void => rejectSpawn(error)
  child.on('error', childError)
  const activePortAbort = new AbortController()
  const drainOutput = async (): Promise<void> => {
    while (outputWrites.size > 0) await Promise.allSettled([...outputWrites])
    if (outputFailure) throw outputFailure
  }
  const cleanup = async (): Promise<void> => {
    child.stdout?.off('data', stdout)
    child.stderr?.off('data', stderr)
    child.stdout?.resume()
    child.stderr?.resume()
    const failures: unknown[] = []
    let childClosed = false
    await terminateAndWait(child, childClose).then(
      () => { childClosed = true },
      (error) => failures.push(error),
    )
    if (childClosed) child.off('error', childError)
    await drainOutput().catch((error) => failures.push(error))
    await store.flush().catch((error) => failures.push(error))
    if (temporaryProfile && childClosed) {
      await rm(profile, { recursive: true, force: true }).catch((error) => failures.push(error))
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Browser cleanup failed')
  }
  let active: DevToolsEndpoint
  let endpoint: string
  let client: CDP.Client
  try {
    active = await Promise.race([waitForActivePort(profile, child, activePortAbort.signal), spawnFailure])
    endpoint = `ws://127.0.0.1:${active.port}${active.path}`
    client = await Promise.race([CDP({ target: endpoint }), spawnFailure])
  } catch (error) {
    activePortAbort.abort()
    try { await cleanup() }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Browser launch failed and cleanup was incomplete') }
    throw error
  }
  let closed = false
  return {
    client,
    endpoint,
    launched: true,
    executable,
    async close() {
      if (closed) return
      closed = true
      await client.Browser.close().catch(() => undefined)
      await client.close().catch(() => undefined)
      await cleanup()
    },
  }
}
