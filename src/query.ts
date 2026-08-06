import { createReadStream } from 'node:fs'
import { lstat, open, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500
const DEFAULT_BYTES = 64 * 1024
const MAX_BYTES = 1024 * 1024
const SENSITIVE_HEADERS = /authorization|cookie|token|secret|(?:api[-_]?key)|auth|session|csrf/i

export interface PageOptions {
  limit?: number
  offset?: number
}

export interface RequestFilters extends PageOptions {
  hopId?: string
  method?: string
  status?: number
  host?: string
  urlContains?: string
  bodyStatus?: string
  includeSensitive?: boolean
}

export interface ScriptFilters extends PageOptions {
  scriptId?: string
  urlContains?: string
}

function page(options: PageOptions): { limit: number; offset: number } {
  const limit = options.limit ?? DEFAULT_LIMIT
  const offset = options.offset ?? 0
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new Error(`limit must be between 1 and ${MAX_LIMIT}`)
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer')
  return { limit, offset }
}

async function artifactFile(root: string, relativePath: string): Promise<string> {
  if (!relativePath || isAbsolute(relativePath)) throw new Error(`Unsafe artifact path: ${JSON.stringify(relativePath)}`)
  const destination = resolve(root, relativePath)
  const traversal = relative(resolve(root), destination)
  if (traversal.startsWith('..') || isAbsolute(traversal)) throw new Error(`Artifact path escapes capture root: ${relativePath}`)
  const metadata = await lstat(destination)
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`Artifact is not a regular file: ${relativePath}`)
  const [realRoot, realDestination] = await Promise.all([realpath(root), realpath(destination)])
  const realTraversal = relative(realRoot, realDestination)
  if (realTraversal.startsWith('..') || isAbsolute(realTraversal)) throw new Error(`Artifact resolves outside capture root: ${relativePath}`)
  return realDestination
}

async function readJson<T>(root: string, relativePath: string): Promise<T> {
  return JSON.parse(await readFile(await artifactFile(root, relativePath), 'utf8')) as T
}

async function findJsonl<T>(root: string, relativePath: string, predicate: (row: T) => boolean): Promise<T | undefined> {
  const path = await artifactFile(root, relativePath)
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  let lineNumber = 0
  for await (const line of lines) {
    lineNumber += 1
    if (!line) continue
    let row: T
    try { row = JSON.parse(line) as T }
    catch { throw new Error(`Invalid JSONL at ${relativePath}:${lineNumber}`) }
    if (predicate(row)) return row
  }
  return undefined
}

async function pageJsonl<T>(
  root: string,
  relativePath: string,
  options: PageOptions,
  predicate: (row: T) => boolean,
  transform: (row: T) => unknown = (row) => row,
): Promise<{ path: string; offset: number; limit: number; matched: number; nextOffset?: number; rows: unknown[] }> {
  const { limit, offset } = page(options)
  const path = await artifactFile(root, relativePath)
  const rows: unknown[] = []
  let matched = 0
  let hasMore = false
  let lineNumber = 0
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  for await (const line of lines) {
    lineNumber += 1
    if (!line) continue
    let row: T
    try { row = JSON.parse(line) as T }
    catch { throw new Error(`Invalid JSONL at ${relativePath}:${lineNumber}`) }
    if (!predicate(row)) continue
    if (matched >= offset && rows.length < limit) rows.push(transform(row))
    else if (matched >= offset + limit) { hasMore = true; break }
    matched += 1
  }
  return {
    path: relativePath,
    offset,
    limit,
    matched,
    ...(hasMore ? { nextOffset: offset + rows.length } : {}),
    rows,
  }
}

function safeUrl(value: unknown, includeSensitive: boolean): unknown {
  if (typeof value !== 'string' || includeSensitive) return value
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) return { scheme: url.protocol, valuesRedacted: true }
    const queryParameters = [...new Set(url.searchParams.keys())].sort()
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return { value: url.href, queryParameters, valuesRedacted: true }
  } catch { return { invalid: true, valuesRedacted: true } }
}

function safeHeaders(value: unknown, includeSensitive: boolean): unknown {
  if (!value || typeof value !== 'object' || includeSensitive) return value
  return Object.fromEntries(Object.entries(value).map(([name, headerValue]) => [
    name,
    SENSITIVE_HEADERS.test(name) ? '[redacted]' : headerValue,
  ]))
}

function sanitizeRow<T extends Record<string, any>>(row: T, includeSensitive = false): T {
  const initiator = row.initiator && typeof row.initiator === 'object' && !includeSensitive
    ? JSON.parse(JSON.stringify(row.initiator, (key, value) => key === 'url' ? safeUrl(value, false) : value))
    : row.initiator
  return {
    ...row,
    ...(row.url === undefined ? {} : { url: safeUrl(row.url, includeSensitive) }),
    ...(row.documentUrl === undefined ? {} : { documentUrl: safeUrl(row.documentUrl, includeSensitive) }),
    ...(row.requestHeaders === undefined ? {} : { requestHeaders: safeHeaders(row.requestHeaders, includeSensitive) }),
    ...(row.responseHeaders === undefined ? {} : { responseHeaders: safeHeaders(row.responseHeaders, includeSensitive) }),
    ...(row.initiator === undefined ? {} : { initiator }),
    ...(row.sourceMapUrl === undefined ? {} : {
      sourceMapUrl: row.sourceMapUrl === 'inline' ? 'inline' : safeUrl(row.sourceMapUrl, includeSensitive),
    }),
  }
}

export async function captureSummary(captureDirectory: string): Promise<unknown> {
  const root = resolve(captureDirectory)
  const index = await readJson<Record<string, any>>(root, 'agent/index.json')
  return {
    schemaVersion: index.schemaVersion,
    requestedUrl: safeUrl(index.requestedUrl, false),
    generatedAt: index.generatedAt,
    completeness: index.completeness,
    hosts: index.hosts,
    requestInventory: index.requestInventory,
    scriptInventory: index.scriptInventory,
    actions: index.actions,
    leads: index.leads,
    evidence: index.evidence,
  }
}

export async function requests(captureDirectory: string, filters: RequestFilters = {}): Promise<unknown> {
  const root = resolve(captureDirectory)
  return pageJsonl<Record<string, any>>(root, 'agent/requests.jsonl', filters, (row) => {
    let url: URL | undefined
    try { url = new URL(String(row.url)) } catch {}
    return (!filters.hopId || row.hopId === filters.hopId)
      && (!filters.method || String(row.method).toUpperCase() === filters.method.toUpperCase())
      && (filters.status === undefined || row.status === filters.status)
      && (!filters.host || url?.host === filters.host)
      && (!filters.urlContains || String(row.url).includes(filters.urlContains))
      && (!filters.bodyStatus || row.body?.status === filters.bodyStatus)
  }, (row) => sanitizeRow(row, filters.includeSensitive))
}

export async function exchange(captureDirectory: string, hopId: string, includeSensitive = false): Promise<unknown> {
  const root = resolve(captureDirectory)
  const row = await findJsonl<Record<string, any>>(root, 'network/exchanges.jsonl', (candidate) => candidate.hopId === hopId)
  if (!row) throw new Error(`Unknown hop ID: ${hopId}`)
  return sanitizeRow(row, includeSensitive)
}

export async function scripts(captureDirectory: string, filters: ScriptFilters = {}): Promise<unknown> {
  const root = resolve(captureDirectory)
  return pageJsonl<Record<string, any>>(root, 'agent/scripts.jsonl', filters, (row) => (
    (!filters.scriptId || row.scriptId === filters.scriptId)
    && (!filters.urlContains || String(row.url).includes(filters.urlContains))
  ), (row) => sanitizeRow(row))
}

async function byteSlice(root: string, relativePath: string, offset = 0, maxBytes = DEFAULT_BYTES): Promise<unknown> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES) throw new Error(`max-bytes must be between 1 and ${MAX_BYTES}`)
  const path = await artifactFile(root, relativePath)
  const metadata = await lstat(path)
  const length = Math.max(0, Math.min(maxBytes, metadata.size - offset))
  const bytes = Buffer.alloc(length)
  const handle = await open(path, 'r')
  let bytesRead = 0
  try {
    while (bytesRead < length) {
      const result = await handle.read(bytes, bytesRead, length - bytesRead, offset + bytesRead)
      if (result.bytesRead <= 0) break
      bytesRead += result.bytesRead
    }
  }
  finally { await handle.close() }
  const contentBytes = bytes.subarray(0, bytesRead)
  let encoding: 'utf8' | 'base64' = 'utf8'
  let content: string
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(contentBytes) }
  catch { encoding = 'base64'; content = contentBytes.toString('base64') }
  return {
    path: relativePath,
    bytes: metadata.size,
    offset,
    returnedBytes: contentBytes.byteLength,
    truncated: offset + contentBytes.byteLength < metadata.size,
    ...(offset + contentBytes.byteLength < metadata.size ? { nextOffset: offset + contentBytes.byteLength } : {}),
    encoding,
    content,
  }
}

export async function body(
  captureDirectory: string,
  hopId: string,
  options: { request?: boolean; offset?: number; maxBytes?: number } = {},
): Promise<unknown> {
  const root = resolve(captureDirectory)
  const mapPath = options.request ? 'network/request-body-map.jsonl' : 'network/body-map.jsonl'
  const row = await findJsonl<Record<string, any>>(root, mapPath, (candidate) => candidate.hopId === hopId)
  if (!row) throw new Error(`Unknown hop ID: ${hopId}`)
  const state = options.request ? row.requestBody : row.body
  if (!state?.path) return { hopId, state, contentAvailable: false }
  return { hopId, state, contentAvailable: true, slice: await byteSlice(root, state.path, options.offset, options.maxBytes) }
}

export async function source(
  captureDirectory: string,
  scriptIdOrPath: string,
  options: { offset?: number; maxBytes?: number } = {},
): Promise<unknown> {
  const root = resolve(captureDirectory)
  const script = await findJsonl<Record<string, any>>(root, 'agent/scripts.jsonl', (row) => (
    row.scriptId === scriptIdOrPath || row.path === scriptIdOrPath
  ))
  if (!script) throw new Error(`Unknown script ID or path: ${scriptIdOrPath}`)
  return { script: sanitizeRow(script), slice: await byteSlice(root, script.path, options.offset, options.maxBytes) }
}

const LEAD_PATHS: Record<string, string> = {
  endpoints: 'agent/leads/endpoints.json',
  dependencies: 'agent/leads/dependencies.json',
  routes: 'agent/leads/source-routes.json',
  signals: 'agent/leads/code-signals.json',
  trace: 'agent/leads/trace-summary.json',
}

export async function leads(captureDirectory: string, name: string, options: PageOptions = {}): Promise<unknown> {
  const root = resolve(captureDirectory)
  const relativePath = LEAD_PATHS[name]
  if (!relativePath) throw new Error(`Unknown lead index: ${name}`)
  const value = await readJson<Record<string, any>>(root, relativePath)
  if (!Array.isArray(value.leads)) return { path: relativePath, ...value }
  const { limit, offset } = page(options)
  const rows = value.leads.slice(offset, offset + limit)
  return {
    path: relativePath,
    ...Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'leads')),
    offset,
    limit,
    ...(offset + rows.length < value.leads.length ? { nextOffset: offset + rows.length } : {}),
    rows,
  }
}

export async function actions(
  captureDirectory: string,
  options: PageOptions & { navigations?: boolean; type?: string } = {},
): Promise<unknown> {
  const root = resolve(captureDirectory)
  const relativePath = options.navigations ? 'actions/navigations.jsonl' : 'actions/events.jsonl'
  return pageJsonl<Record<string, any>>(root, relativePath, options, (row) => !options.type || row.type === options.type)
}
