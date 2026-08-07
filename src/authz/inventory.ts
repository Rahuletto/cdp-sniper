import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { isAbsolute, relative, resolve } from 'node:path'
import { lstat, realpath } from 'node:fs/promises'
import {
  IDENTIFIER_PATTERNS,
  isOwnerParameter,
  isSecurityParameter,
  type IdentifierOccurrence,
  type IdentifierPattern,
  type IdCategory,
} from './patterns'

const STATIC_ASSET = /\.(css|js|mjs|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|mp4|webm|pdf|wasm|map)(?:$|[?#])/i
const STATIC_TYPES = new Set(['Script', 'Stylesheet', 'Font', 'Image', 'Media', 'Manifest', 'Other'])
const RESOURCE_PATH_HINT = /(^|\/)(users?|accounts?|orders?|invoices?|documents?|reports?|projects?|members?|teams?|posts?|messages?|files?|items?|customers?|clients?|products?|transactions?|payments?|profiles?|assets?|queues?|roles?|permissions?)($|\/)/i

/** Query parameters that carry pagination, offsets, or scoping rather than an object reference. */
const NON_OBJECT_QUERY = new Set([
  'limit', 'offset', 'page', 'size', 'cursor', 'skip', 'take', 'count', 'max', 'per_page', 'per-page',
  'page_size', 'page-size', 'days', 'start', 'end', 'from', 'to', 'since', 'until', 'before', 'after',
  'index', 'version', 'revision', 'timestamp', 'expires', 'ttl', 'depth', 'level', 'q', 'query',
])

export interface InventoryExchange {
  hopId: string
  method: string
  url: string
  status?: number
  mimeType?: string
  resourceType?: string
  documentUrl?: string
  requestBody: { status: string; path?: string; bytes?: number }
  body: { status: string; path?: string; bytes?: number }
  requestHeaders?: Record<string, string>
}

export interface IdentifierOccurrenceWithCategory extends IdentifierOccurrence {
  category: IdCategory
  label: string
}

export interface CandidateEndpoint {
  group: string
  hopId: string
  method: string
  url: string
  pathTemplate: string
  identifiers: IdentifierOccurrenceWithCategory[]
  baselineStatus?: number
  baselineMime?: string
  mutation: boolean
  ownerParameter: boolean
  bodyCaptured: boolean
}

function parseIdentifiers(value: string, kind: IdentifierOccurrence['kind'], name: string | undefined, patterns: IdentifierPattern[]): IdentifierOccurrenceWithCategory[] {
  const occurrences: IdentifierOccurrenceWithCategory[] = []
  const found = new Set<string>()
  if (name && isOwnerParameter(name)) {
    const key = `${kind}:${name}:${value}`
    if (!found.has(key)) {
      found.add(key)
      occurrences.push({ kind, name, value, category: 'slug', label: 'owner-named parameter' })
    }
  }
  for (const pattern of patterns) {
    for (const match of pattern.match(value)) {
      const key = `${kind}:${name ?? ''}:${match}`
      if (found.has(key)) continue
      found.add(key)
      occurrences.push({ kind, ...(name === undefined ? {} : { name }), value: match, category: pattern.category, label: pattern.label })
    }
  }
  return occurrences
}

export function buildPathTemplate(pathname: string): string {
  const segments = decodeURIComponent(pathname).split('/').filter(Boolean)
  const template = segments.map((segment) => {
    if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(segment)) return '{id}'
    if (/^[0-9a-f]{24}$/i.test(segment)) return '{id}'
    if (/^[0-9a-f]{40}$/i.test(segment)) return '{id}'
    if (/^[0-9a-f]{64}$/i.test(segment)) return '{id}'
    if (/^[0-9a-f]{16}$/i.test(segment)) return '{id}'
    if (/^[0-9]{3,}$/.test(segment)) return '{id}'
    if (segment.length >= 8 && /^[A-Za-z0-9_-]{8,64}$/.test(segment)) return '{id}'
    return segment
  }).join('/')
  return template ? `/${template}` : ''
}

export function analyzeUrl(urlString: string, patterns: IdentifierPattern[] = IDENTIFIER_PATTERNS): { origin: string; pathTemplate: string; identifiers: IdentifierOccurrenceWithCategory[]; path: string } {
  const url = new URL(urlString)
  const identifiers: IdentifierOccurrenceWithCategory[] = []
  const decodedPath = decodeURIComponent(url.pathname)
  const segments = decodedPath.split('/').filter(Boolean)
  segments.forEach((segment, index) => {
    const name = index === segments.length - 1 ? undefined : `segment:${index}`
    identifiers.push(...parseIdentifiers(segment, 'path', name, patterns))
  })
  for (const [key, value] of url.searchParams) {
    if (isSecurityParameter(key)) continue
    if (NON_OBJECT_QUERY.has(key.toLowerCase()) && !isOwnerParameter(key)) continue
    identifiers.push(...parseIdentifiers(value, 'query', key, patterns))
    // A security-parameter value can still be an object reference in its own right.
    identifiers.push(...parseIdentifiers(value, 'query', undefined, patterns))
  }
  return { origin: url.origin, pathTemplate: buildPathTemplate(url.pathname), identifiers: unique(identifiers), path: decodedPath }
}

function unique(occurrences: IdentifierOccurrenceWithCategory[]): IdentifierOccurrenceWithCategory[] {
  const seen = new Set<string>()
  return occurrences.filter((occurrence) => {
    const key = `${occurrence.kind}:${occurrence.name ?? ''}:${occurrence.value}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function candidateFor(exchange: InventoryExchange, patterns: IdentifierPattern[]): CandidateEndpoint | undefined {
  if (exchange.method === 'OPTIONS' || exchange.method === 'CONNECT') return undefined
  const { origin, pathTemplate, identifiers } = analyzeUrl(exchange.url, patterns)
  if (identifiers.length === 0) return undefined
  const path = pathTemplate || '/'
  const group = `${exchange.method} ${origin}${path}`
  const ownerHint = identifiers.some((occurrence) => occurrence.name !== undefined && isOwnerParameter(occurrence.name))
    || RESOURCE_PATH_HINT.test(decodeURIComponent(new URL(exchange.url).pathname))
  return {
    group,
    hopId: exchange.hopId,
    method: exchange.method,
    url: exchange.url,
    pathTemplate: path,
    identifiers,
    ...(exchange.status === undefined ? {} : { baselineStatus: exchange.status }),
    ...(exchange.mimeType ? { baselineMime: exchange.mimeType } : {}),
    mutation: !['GET', 'HEAD'].includes(exchange.method),
    ownerParameter: ownerHint,
    bodyCaptured: exchange.body?.status === 'complete',
  }
}

export function isInterestingExchange(exchange: InventoryExchange): boolean {
  if (exchange.method === 'OPTIONS') return false
  let url: URL
  try { url = new URL(exchange.url) } catch { return false }
  if (STATIC_ASSET.test(url.pathname)) return false
  if (exchange.resourceType && STATIC_TYPES.has(exchange.resourceType)) return false
  if (url.pathname === '/' || url.pathname === '/favicon.ico') return false
  return true
}

export interface InventoryResult {
  capture: string
  scanned: number
  candidates: CandidateEndpoint[]
  groups: Array<{ group: string; candidates: CandidateEndpoint[] }>
  patterns: string[]
}

export async function scanCapture(captureDirectory: string, customPatterns: IdentifierPattern[] = []): Promise<InventoryResult> {
  const root = resolve(captureDirectory)
  const path = await safeArtifactPath(root, 'agent/requests.jsonl')
  const patterns = [...IDENTIFIER_PATTERNS, ...customPatterns]
  const candidates: CandidateEndpoint[] = []
  let scanned = 0
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line) continue
    let exchange: InventoryExchange
    try { exchange = JSON.parse(line) as InventoryExchange } catch { continue }
    if (!isInterestingExchange(exchange)) continue
    scanned += 1
    const candidate = candidateFor(exchange, patterns)
    if (candidate) candidates.push(candidate)
  }
  candidates.sort((a, b) => signal(a) - signal(b))
  const byGroup = new Map<string, CandidateEndpoint[]>()
  for (const candidate of candidates) {
    const list = byGroup.get(candidate.group) ?? []
    list.push(candidate)
    byGroup.set(candidate.group, list)
  }
  const groups = [...byGroup.entries()].map(([group, list]) => ({ group, candidates: list }))
  return { capture: captureDirectory, scanned, candidates, groups, patterns: customPatterns.map((pattern) => pattern.label) }
}

/** Lower is stronger signal: explicit owner param, then mutations, then more identifiers. */
function signal(candidate: CandidateEndpoint): number {
  let score = 0
  if (candidate.ownerParameter) score -= 1_000_000
  if (candidate.mutation) score -= 100_000
  score -= Math.min(candidate.identifiers.length, 4) * 10_000
  if (candidate.bodyCaptured) score -= 1_000
  return score
}

async function safeArtifactPath(root: string, relativePath: string): Promise<string> {
  if (isAbsolute(relativePath)) throw new Error(`Unsafe artifact path: ${relativePath}`)
  const destination = resolve(root, relativePath)
  const traversal = relative(resolve(root), destination)
  if (traversal.startsWith('..') || isAbsolute(traversal)) throw new Error(`Artifact path escapes capture root: ${relativePath}`)
  const metadata = await lstat(destination)
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`Artifact is not a regular file: ${relativePath}`)
  const [realRoot, realDestination] = await Promise.all([realpath(root), realpath(destination)])
  if (relative(realRoot, realDestination).startsWith('..')) throw new Error(`Artifact resolves outside capture root: ${relativePath}`)
  return realDestination
}

export function printableCandidate(candidate: CandidateEndpoint): unknown {
  return {
    group: candidate.group,
    hopId: candidate.hopId,
    method: candidate.method,
    pathTemplate: candidate.pathTemplate,
    mutation: candidate.mutation,
    ownerParameter: candidate.ownerParameter,
    bodyCaptured: candidate.bodyCaptured,
    ...(candidate.baselineStatus === undefined ? {} : { baselineStatus: candidate.baselineStatus }),
    identifiers: candidate.identifiers.map(({ kind, name, category, label }) => ({
      kind, ...(name === undefined ? {} : { name }), category, label, valueRedacted: true,
    })),
  }
}
