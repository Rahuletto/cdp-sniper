import { createReadStream } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import type { ArtifactStore } from './artifact-store'
import type { RequestSummary } from './network-capture'
import type { SourceSummary } from './source-capture'

interface LeadIndexSummary {
  endpoints: { count: number; overflow: number; path: string }
  dependencies: { count: number; overflow: number; path: string }
  codeSignals: { count: number; overflow: number; path: string }
  sourceRoutes: { count: number; overflow: number; path: string }
  trace: { available: boolean; path: string; eventCount: number }
}

const MAX_SIGNALS = 1_000
const MAX_ROUTES = 1_000
const MAX_MAP_BYTES = 50_000_000
const MAX_SCRIPT_ANALYSIS_BYTES = 20_000_000
const MAX_TOTAL_SCRIPT_ANALYSIS_BYTES = 200_000_000
const MAX_TRACE_TIMING_LEADS = 500
const MAX_TRACE_LONG_TASKS = 200
const MAX_ENDPOINTS = 5_000
const MAX_DEPENDENCIES = 5_000
const MAX_TOTAL_MAP_BYTES = 200_000_000
const MAX_MAP_SOURCES = 100_000
const MAX_VALUES_PER_ENDPOINT = 100
const MAX_SKIPPED_ITEMS = 1_000
const MAX_TRACE_KEYS = 5_000
const MAX_TRACE_KEY_LENGTH = 200

function pathTemplate(pathname: string): string {
  return pathname.split('/').map((segment) => {
    if (/^\d+$/.test(segment)) return ':id'
    if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(segment)) return ':uuid'
    if (/^[0-9a-f]{16,}$/i.test(segment) || /^[A-Za-z0-9_-]{24,}$/.test(segment)) return ':token'
    return segment
  }).join('/')
}

function safeUrlReference(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) return undefined
    url.username = ''
    url.password = ''
    url.pathname = pathTemplate(url.pathname)
    url.search = ''
    url.hash = ''
    return url.href
  } catch { return undefined }
}

function endpointLeads(requests: RequestSummary[], requestedUrl: string): { leads: unknown[]; overflow: number } {
  const requestedOrigin = new URL(requestedUrl).origin
  const grouped = new Map<string, {
    origin: string
    method: string
    pathTemplate: string
    sameOrigin: boolean
    count: number
    queryParameters: Set<string>
    statuses: Set<number>
    mimeTypes: Set<string>
    resourceTypes: Set<string>
    hopIds: string[]
    valueOverflow: number
  }>()
  let overflow = 0
  for (const request of requests) {
    let url: URL
    try { url = new URL(request.url) } catch { continue }
    if (!['http:', 'https:'].includes(url.protocol)) continue
    const template = pathTemplate(url.pathname)
    const key = `${request.method} ${url.origin}${template}`
    let lead = grouped.get(key)
    if (!lead && grouped.size >= MAX_ENDPOINTS) {
      overflow += 1
      continue
    }
    lead ??= {
      origin: url.origin,
      method: request.method,
      pathTemplate: template,
      sameOrigin: url.origin === requestedOrigin,
      count: 0,
      queryParameters: new Set(),
      statuses: new Set(),
      mimeTypes: new Set(),
      resourceTypes: new Set(),
      hopIds: [],
      valueOverflow: 0,
    }
    lead.count += 1
    for (const name of url.searchParams.keys()) {
      if (/^[A-Za-z_][A-Za-z0-9_.\[\]-]{0,79}$/.test(name)) {
        if (lead.queryParameters.has(name) || lead.queryParameters.size < MAX_VALUES_PER_ENDPOINT) lead.queryParameters.add(name)
        else lead.valueOverflow += 1
      }
    }
    if (request.status !== undefined) lead.statuses.add(request.status)
    if (request.mimeType) {
      if (lead.mimeTypes.has(request.mimeType) || lead.mimeTypes.size < MAX_VALUES_PER_ENDPOINT) lead.mimeTypes.add(request.mimeType)
      else lead.valueOverflow += 1
    }
    if (request.resourceType) {
      if (lead.resourceTypes.has(request.resourceType) || lead.resourceTypes.size < MAX_VALUES_PER_ENDPOINT) lead.resourceTypes.add(request.resourceType)
      else lead.valueOverflow += 1
    }
    if (lead.hopIds.length < 5) lead.hopIds.push(request.hopId)
    grouped.set(key, lead)
  }
  const leads = [...grouped.values()].map((lead) => ({
    ...lead,
    queryParameters: [...lead.queryParameters].sort(),
    statuses: [...lead.statuses].sort((a, b) => a - b),
    mimeTypes: [...lead.mimeTypes].sort(),
    resourceTypes: [...lead.resourceTypes].sort(),
  })).sort((a, b) => `${a.origin}${a.pathTemplate}${a.method}`.localeCompare(`${b.origin}${b.pathTemplate}${b.method}`))
  return { leads, overflow }
}

function packageFromSource(source: string): { package: string; version?: string } | undefined {
  const normalized = source.replaceAll('\\', '/').replace(/^webpack:\/\//, '')
  const pnpm = /\/\.pnpm\/((?:@[^/+]+\+)?[^/@+]+)@([^/]+)\/node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(normalized)
  if (pnpm) return { package: pnpm[3]!, version: pnpm[2]! }
  const nodeModules = /\/node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(normalized)
  if (nodeModules) return { package: nodeModules[1]! }
  return undefined
}

async function dependencyLeads(store: ArtifactStore, scripts: SourceSummary[]): Promise<{ leads: unknown[]; overflow: number; skippedMaps: unknown[]; skippedMapOverflow: number }> {
  const leads = new Map<string, unknown>()
  const skippedMaps: unknown[] = []
  let overflow = 0
  let skippedMapOverflow = 0
  let analyzedMapBytes = 0
  for (const script of scripts) {
    if (script.sourceMapPath) {
      const mapPath = store.path(script.sourceMapPath)
      const metadata = await stat(mapPath)
      if (metadata.size > MAX_MAP_BYTES || analyzedMapBytes + metadata.size > MAX_TOTAL_MAP_BYTES) {
        if (skippedMaps.length < MAX_SKIPPED_ITEMS) skippedMaps.push({ sourceMapPath: script.sourceMapPath, bytes: metadata.size, reason: metadata.size > MAX_MAP_BYTES ? 'per-map-analysis-limit' : 'total-analysis-limit' })
        else skippedMapOverflow += 1
        continue
      }
      try {
        const map = JSON.parse(await readFile(mapPath, 'utf8')) as { sources?: unknown[] }
        analyzedMapBytes += metadata.size
        const mapSources = map.sources ?? []
        if (mapSources.length > MAX_MAP_SOURCES) {
          if (skippedMaps.length < MAX_SKIPPED_ITEMS) skippedMaps.push({ sourceMapPath: script.sourceMapPath, reason: 'source-count-limit', omitted: mapSources.length - MAX_MAP_SOURCES })
          else skippedMapOverflow += 1
        }
        for (const [sourceIndex, value] of mapSources.slice(0, MAX_MAP_SOURCES).entries()) {
          if (typeof value !== 'string') continue
          const dependency = packageFromSource(value)
          if (!dependency) continue
          const key = `${dependency.package}@${dependency.version ?? '?'}`
          if (!leads.has(key) && leads.size >= MAX_DEPENDENCIES) { overflow += 1; continue }
          if (!leads.has(key)) leads.set(key, {
            ...dependency,
            confidence: dependency.version ? 'high' : 'medium',
            basis: 'source-map-path',
            evidence: { scriptPath: script.path, sourceMapPath: script.sourceMapPath, sourceIndex },
          })
        }
      } catch (error) {
        if (skippedMaps.length < MAX_SKIPPED_ITEMS) skippedMaps.push({ sourceMapPath: script.sourceMapPath, reason: 'parse-failed', error: error instanceof Error ? error.message : String(error) })
        else skippedMapOverflow += 1
      }
    }
    try {
      const url = new URL(script.url)
      const cdn = /\/(?:npm\/)?((?:@[^/@]+\/)?[^/@]+)@([^/]+)/.exec(url.pathname)
      if (['cdn.jsdelivr.net', 'unpkg.com'].includes(url.hostname) && cdn) {
        const key = `${cdn[1]}@${cdn[2]}`
        if (!leads.has(key) && leads.size >= MAX_DEPENDENCIES) { overflow += 1; continue }
        if (!leads.has(key)) leads.set(key, {
          package: cdn[1],
          version: cdn[2],
          confidence: 'high',
          basis: 'versioned-cdn-url',
          evidence: { scriptPath: script.path, url: safeUrlReference(script.url) },
        })
      }
    } catch {}
  }
  return { leads: [...leads.values()], overflow, skippedMaps, skippedMapOverflow }
}

const SIGNAL_RULES: Array<{ id: string; pattern: RegExp }> = [
  { id: 'dom-inner-html', pattern: /\.innerHTML\b/g },
  { id: 'dom-insert-adjacent-html', pattern: /\.insertAdjacentHTML\s*\(/g },
  { id: 'dom-document-write', pattern: /document\.write(?:ln)?\s*\(/g },
  { id: 'dynamic-eval', pattern: /\beval\s*\(/g },
  { id: 'dynamic-function', pattern: /\bnew\s+Function\s*\(/g },
  { id: 'window-message-listener', pattern: /addEventListener\s*\(\s*['"]message['"]/g },
  { id: 'window-post-message', pattern: /\.postMessage\s*\(/g },
  { id: 'websocket-client', pattern: /\bnew\s+WebSocket\s*\(/g },
  { id: 'event-source-client', pattern: /\bnew\s+EventSource\s*\(/g },
]

function lineStarts(source: string): number[] {
  const starts = [0]
  for (let index = source.indexOf('\n'); index !== -1; index = source.indexOf('\n', index + 1)) starts.push(index + 1)
  return starts
}

function locationAt(starts: number[], offset: number): { offset: number; line: number; column: number } {
  let low = 0
  let high = starts.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (starts[middle]! <= offset) low = middle + 1
    else high = middle
  }
  const lineIndex = Math.max(0, low - 1)
  return { offset, line: lineIndex + 1, column: offset - starts[lineIndex]! + 1 }
}

async function writeTraceSummary(store: ArtifactStore): Promise<{ available: boolean; path: string; eventCount: number }> {
  const outputPath = 'agent/leads/trace-summary.json'
  const tracePath = store.path('trace/events.jsonl')
  try { await access(tracePath) }
  catch {
    await store.writeJson(outputPath, { schemaVersion: 1, available: false, reason: 'trace-events-not-captured' })
    return { available: false, path: outputPath, eventCount: 0 }
  }

  const categories = new Map<string, number>()
  const names = new Map<string, number>()
  const timingLeads: unknown[] = []
  const longTasks: unknown[] = []
  let eventCount = 0
  let parseErrors = 0
  let userTimingCount = 0
  let longTaskCount = 0
  let traceKeyOverflow = 0
  let minimumTimestamp: number | undefined
  let maximumTimestamp: number | undefined
  const lines = createInterface({ input: createReadStream(tracePath), crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line) continue
    let batch: any
    try { batch = JSON.parse(line) }
    catch { parseErrors += 1; continue }
    for (const event of Array.isArray(batch.value) ? batch.value : []) {
      eventCount += 1
      if (typeof event.ts === 'number') {
        minimumTimestamp = minimumTimestamp === undefined ? event.ts : Math.min(minimumTimestamp, event.ts)
        const end = event.ts + (typeof event.dur === 'number' ? event.dur : 0)
        maximumTimestamp = maximumTimestamp === undefined ? end : Math.max(maximumTimestamp, end)
      }
      const rawName = typeof event.name === 'string' ? event.name : '(unnamed)'
      const name = rawName.slice(0, MAX_TRACE_KEY_LENGTH)
      if (names.has(name) || names.size < MAX_TRACE_KEYS) names.set(name, (names.get(name) ?? 0) + 1)
      else traceKeyOverflow += 1
      const eventCategories = typeof event.cat === 'string'
        ? event.cat.split(',').filter(Boolean).slice(0, MAX_VALUES_PER_ENDPOINT)
        : []
      for (const rawCategory of eventCategories) {
        const category = rawCategory.slice(0, MAX_TRACE_KEY_LENGTH)
        if (categories.has(category) || categories.size < MAX_TRACE_KEYS) categories.set(category, (categories.get(category) ?? 0) + 1)
        else traceKeyOverflow += 1
      }
      if (eventCategories.includes('blink.user_timing')) {
        userTimingCount += 1
        if (timingLeads.length < MAX_TRACE_TIMING_LEADS) {
          timingLeads.push({ name, phase: event.ph, timestampUs: event.ts, durationUs: event.dur, processId: event.pid, threadId: event.tid })
        }
      }
      if (name === 'RunTask' && typeof event.dur === 'number' && event.dur >= 50_000) {
        longTaskCount += 1
        if (longTasks.length < MAX_TRACE_LONG_TASKS) {
          longTasks.push({ timestampUs: event.ts, durationUs: event.dur, processId: event.pid, threadId: event.tid })
        }
      }
    }
  }
  const top = (values: Map<string, number>, limit: number) => [...values]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit)
  await store.writeJson(outputPath, {
    schemaVersion: 1,
    available: true,
    notice: 'Compact timing leads only. Timestamps and durations are Chrome trace microseconds; inspect raw trace events for proof.',
    eventCount,
    parseErrors,
    traceKeyOverflow,
    timestampRangeUs: minimumTimestamp === undefined ? undefined : { start: minimumTimestamp, end: maximumTimestamp },
    topCategories: top(categories, 100),
    topEventNames: top(names, 100),
    userTimingLeads: timingLeads,
    userTimingOverflow: userTimingCount - timingLeads.length,
    longTasks,
    longTaskOverflow: longTaskCount - longTasks.length,
  })
  return { available: true, path: outputPath, eventCount }
}

async function sourceLeads(store: ArtifactStore, scripts: SourceSummary[]): Promise<{
  signals: unknown[]
  signalOverflow: number
  routes: unknown[]
  routeOverflow: number
  skippedScripts: unknown[]
  skippedScriptOverflow: number
}> {
  const signals: unknown[] = []
  const routes: unknown[] = []
  let signalOverflow = 0
  let routeOverflow = 0
  let analyzedBytes = 0
  const skippedScripts: unknown[] = []
  let skippedScriptOverflow = 0
  const seenRoutes = new Set<string>()
  const routePattern = /["'`](\/(?:api|graphql|auth|oauth|admin|internal|v\d+)(?:\/[A-Za-z0-9._~!$&()*+,;=:@%?{}\[\]-]+)*)["'`]/gi
  for (const script of scripts) {
    const scriptPath = store.path(script.path)
    const metadata = await stat(scriptPath)
    if (metadata.size > MAX_SCRIPT_ANALYSIS_BYTES || analyzedBytes + metadata.size > MAX_TOTAL_SCRIPT_ANALYSIS_BYTES) {
      if (skippedScripts.length < MAX_SKIPPED_ITEMS) {
        skippedScripts.push({
          scriptPath: script.path,
          bytes: metadata.size,
          reason: metadata.size > MAX_SCRIPT_ANALYSIS_BYTES ? 'per-script-analysis-limit' : 'total-analysis-limit',
        })
      } else skippedScriptOverflow += 1
      continue
    }
    let source: string
    try { source = await readFile(scriptPath, 'utf8') }
    catch (error) {
      if (skippedScripts.length < MAX_SKIPPED_ITEMS) skippedScripts.push({ scriptPath: script.path, bytes: metadata.size, reason: 'read-failed', error: error instanceof Error ? error.message : String(error) })
      else skippedScriptOverflow += 1
      continue
    }
    analyzedBytes += metadata.size
    const starts = lineStarts(source)
    for (const rule of SIGNAL_RULES) {
      rule.pattern.lastIndex = 0
      for (let match = rule.pattern.exec(source); match; match = rule.pattern.exec(source)) {
        const lead = {
          ruleId: rule.id,
          confidence: 'lead-only',
          evidence: { scriptPath: script.path, scriptUrl: safeUrlReference(script.url), ...locationAt(starts, match.index) },
        }
        if (signals.length < MAX_SIGNALS) signals.push(lead)
        else signalOverflow += 1
      }
    }
    routePattern.lastIndex = 0
    for (let match = routePattern.exec(source); match; match = routePattern.exec(source)) {
      let candidate: URL
      try { candidate = new URL(match[1]!, 'https://capture.invalid') } catch { continue }
      const route = candidate.pathname
      const queryParameters = [...candidate.searchParams.keys()]
        .filter((name) => /^[A-Za-z_][A-Za-z0-9_.\[\]-]{0,79}$/.test(name))
        .sort()
      const key = `${script.path}:${route}?${queryParameters.join('&')}`
      if (seenRoutes.has(key)) continue
      if (routes.length >= MAX_ROUTES) { routeOverflow += 1; continue }
      seenRoutes.add(key)
      const lead = {
        route,
        queryParameters,
        confidence: 'source-string',
        evidence: { scriptPath: script.path, scriptUrl: safeUrlReference(script.url), ...locationAt(starts, match.index + 1) },
      }
      routes.push(lead)
    }
  }
  return { signals, signalOverflow, routes, routeOverflow, skippedScripts, skippedScriptOverflow }
}

export async function writeContextIndexes(
  store: ArtifactStore,
  requests: RequestSummary[],
  scripts: SourceSummary[],
): Promise<LeadIndexSummary> {
  const endpoints = endpointLeads(requests, store.requestedUrl)
  const dependencies = await dependencyLeads(store, scripts)
  const source = await sourceLeads(store, scripts)
  const trace = await writeTraceSummary(store)
  await store.writeJson('agent/leads/endpoints.json', {
    schemaVersion: 1,
    notice: 'Observed endpoint inventory. Query values are intentionally omitted.',
    overflow: endpoints.overflow,
    leads: endpoints.leads,
  })
  await store.writeJson('agent/leads/dependencies.json', {
    schemaVersion: 1,
    notice: 'Component leads only. Presence does not establish a vulnerable version or reachable vulnerability.',
    overflow: dependencies.overflow,
    skippedMaps: dependencies.skippedMaps,
    skippedMapOverflow: dependencies.skippedMapOverflow,
    leads: dependencies.leads,
  })
  await store.writeJson('agent/leads/code-signals.json', {
    schemaVersion: 1,
    notice: 'Static search leads, not findings. Confirm attacker control, reachability, validation, and impact.',
    overflow: source.signalOverflow,
    skippedScripts: source.skippedScripts,
    skippedScriptOverflow: source.skippedScriptOverflow,
    leads: source.signals,
  })
  await store.writeJson('agent/leads/source-routes.json', {
    schemaVersion: 1,
    notice: 'Route-like source strings, not proof that an endpoint exists or executed.',
    overflow: source.routeOverflow,
    skippedScripts: source.skippedScripts,
    skippedScriptOverflow: source.skippedScriptOverflow,
    leads: source.routes,
  })
  return {
    endpoints: { count: endpoints.leads.length, overflow: endpoints.overflow, path: 'agent/leads/endpoints.json' },
    dependencies: { count: dependencies.leads.length, overflow: dependencies.overflow, path: 'agent/leads/dependencies.json' },
    codeSignals: { count: source.signals.length, overflow: source.signalOverflow, path: 'agent/leads/code-signals.json' },
    sourceRoutes: { count: source.routes.length, overflow: source.routeOverflow, path: 'agent/leads/source-routes.json' },
    trace,
  }
}
