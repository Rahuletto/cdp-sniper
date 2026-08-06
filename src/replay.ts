import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { RequestBodyState } from './network-capture'

interface CapturedExchange {
  hopId: string
  url: string
  method: string
  requestHeaders?: Record<string, string>
  requestBody: RequestBodyState
}

export interface ReplayPlan {
  hopId: string
  url: string
  method: string
  headers: Record<string, string>
  sensitiveHeaderNames: string[]
  requestBody: RequestBodyState
}

const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-api-key'])
const UNSAFE_FETCH_HEADERS = new Set(['connection', 'content-length', 'host', 'transfer-encoding', 'accept-encoding'])
const SAFE_REPLAY_HEADERS = new Set([
  'accept', 'accept-language', 'cache-control', 'content-type', 'if-match', 'if-modified-since',
  'if-none-match', 'if-unmodified-since', 'pragma', 'range',
])

async function requestBodyPath(root: string, path: string, expectedBytes: number): Promise<string> {
  if (!path || isAbsolute(path)) throw new Error(`Unsafe artifact path: ${JSON.stringify(path)}`)
  const normalizedPath = path.replaceAll('\\', '/')
  const components = normalizedPath.split('/')
  if (components.length !== 3 || components[0] !== 'network' || components[1] !== 'request-bodies' || !components[2]) {
    throw new Error('Replay body must be a direct child of network/request-bodies')
  }
  const destination = resolve(root, path)
  const traversal = relative(root, destination)
  if (traversal.startsWith('..') || isAbsolute(traversal)) throw new Error(`Artifact path escapes capture root: ${path}`)
  const networkDirectory = resolve(root, 'network')
  const bodyDirectory = resolve(networkDirectory, 'request-bodies')
  if ((await lstat(networkDirectory)).isSymbolicLink() || (await lstat(bodyDirectory)).isSymbolicLink()) {
    throw new Error('Replay body directories must not be symlinks')
  }
  const metadata = await lstat(destination)
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error('Replay body must be a regular non-symlink file')
  const realCaptureRoot = await realpath(root)
  const realRoot = await realpath(bodyDirectory)
  const bodyRootTraversal = relative(realCaptureRoot, realRoot)
  if (bodyRootTraversal.startsWith('..') || isAbsolute(bodyRootTraversal)) throw new Error('Replay body directory resolves outside capture root')
  const realDestination = await realpath(destination)
  const realTraversal = relative(realRoot, realDestination)
  if (realTraversal.startsWith('..') || isAbsolute(realTraversal)) throw new Error('Replay body resolves outside network/request-bodies')
  if (metadata.size !== expectedBytes) throw new Error(`Replay body length mismatch: expected ${expectedBytes}, found ${metadata.size}`)
  const expectedHash = basename(path).split('.', 1)[0]
  const bytes = await readFile(realDestination)
  const actualHash = createHash('sha256').update(bytes).digest('hex')
  if (!/^[a-f0-9]{64}$/.test(expectedHash ?? '') || actualHash !== expectedHash) throw new Error('Replay body hash does not match its content-addressed path')
  return realDestination
}

export async function readRequestBody(captureDirectory: string, state: RequestBodyState): Promise<Uint8Array | undefined> {
  if (state.status !== 'complete') return undefined
  return await readFile(await requestBodyPath(resolve(captureDirectory), state.path, state.bytes))
}

export async function loadReplayPlan(captureDirectory: string, hopId: string): Promise<ReplayPlan> {
  const root = resolve(captureDirectory)
  let exchange: CapturedExchange | undefined
  const lines = createInterface({ input: createReadStream(resolve(root, 'network/exchanges.jsonl')), crlfDelay: Infinity })
  for await (const row of lines) {
    if (!row) continue
    const candidate = JSON.parse(row) as CapturedExchange
    if (candidate.hopId === hopId) { exchange = candidate; break }
  }
  if (!exchange) throw new Error(`Unknown hop ID: ${hopId}`)
  const url = new URL(exchange.url)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Replay does not support ${url.protocol} URLs`)
  const headers = exchange.requestHeaders ?? {}
  const sensitiveHeaderNames = Object.keys(headers)
    .filter((name) => !SAFE_REPLAY_HEADERS.has(name.toLowerCase()) || SENSITIVE_HEADERS.has(name.toLowerCase()))
    .sort()
  return {
    hopId,
    url: url.href,
    method: exchange.method,
    headers,
    sensitiveHeaderNames,
    requestBody: exchange.requestBody,
  }
}

function printableUrl(value: string): { url: string; queryParameters: string[] } {
  const url = new URL(value)
  const queryParameters = [...new Set(url.searchParams.keys())].sort()
  url.username = ''
  url.password = ''
  url.search = ''
  url.hash = ''
  return { url: url.href, queryParameters }
}

export function printableReplayPlan(plan: ReplayPlan): unknown {
  return {
    hopId: plan.hopId,
    ...printableUrl(plan.url),
    method: plan.method,
    headerNames: Object.keys(plan.headers).sort(),
    sensitiveHeaderNames: plan.sensitiveHeaderNames,
    requestBody: plan.requestBody,
    notice: 'Dry run only. Header values and request-body content are not printed.',
  }
}

export function replayHeaders(plan: ReplayPlan, includeCredentials: boolean): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(plan.headers)) {
    const normalized = name.toLowerCase()
    if (UNSAFE_FETCH_HEADERS.has(normalized) || normalized.startsWith('sec-')) continue
    if (!includeCredentials && !SAFE_REPLAY_HEADERS.has(normalized)) continue
    headers.set(name, value)
  }
  return headers
}

export async function executeReplay(
  captureDirectory: string,
  plan: ReplayPlan,
  options: { allowOrigin: string; includeCredentials: boolean; acknowledgeSideEffects: boolean },
): Promise<{ status: number; statusText: string; url: string; responseHeaderNames: string[]; bytes: number }> {
  if (!options.acknowledgeSideEffects) throw new Error('Execution requires --acknowledge-side-effects')
  const origin = new URL(plan.url).origin
  if (new URL(options.allowOrigin).origin !== origin) throw new Error(`Replay origin ${origin} is not allowed`)
  if (plan.requestBody.status === 'partial' || plan.requestBody.status === 'unavailable' || plan.requestBody.status === 'pending') {
    throw new Error(`Cannot replay a request with ${plan.requestBody.status} body evidence`)
  }

  const headers = replayHeaders(plan, options.includeCredentials)

  let body: BodyInit | undefined
  if (plan.requestBody.status === 'complete') {
    const path = await requestBodyPath(resolve(captureDirectory), plan.requestBody.path, plan.requestBody.bytes)
    const bytes = await readFile(path)
    body = new Blob([Uint8Array.from(bytes)])
  }
  const response = await fetch(plan.url, {
    method: plan.method,
    headers,
    ...(body ? { body } : {}),
    redirect: 'manual',
  })
  const responseBody = await response.arrayBuffer()
  return {
    status: response.status,
    statusText: response.statusText,
    url: printableUrl(response.url).url,
    responseHeaderNames: [...response.headers.keys()].sort(),
    bytes: responseBody.byteLength,
  }
}
