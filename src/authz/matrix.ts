import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { loadReplayPlan, replayHeaders, readRequestBody, type ReplayPlan } from '../replay'
import { classifyProbe, type EndpointSample, type Verdict } from './differential'
import { scanCapture, type CandidateEndpoint } from './inventory'
import { isOwnerParameter, type IdentifierPattern } from './patterns'

export type ProbeRole = 'owner' | 'peer' | 'unauthenticated'
export type ProbeKind = 'baseline' | 'identity-swap' | 'object-swap' | 'unauthenticated'

export interface ProbeStep {
  probeId: string
  group: string
  role: ProbeRole
  kind: ProbeKind
  method: string
  url: string
  hopId: string
}

export interface PeerAccount {
  name: string
  headers?: Record<string, string>
  cookie?: string
}

export interface AuthzOptions {
  allowOrigin: string
  acknowledgeSideEffects: boolean
  peerAccount?: PeerAccount
  swapObjectValue?: string
  allowMutations?: boolean
  targets?: string[]
  patterns?: IdentifierPattern[]
}

export interface AuthzFindings {
  group: string
  hopId: string
  method: string
  verdict: Verdict
  rationale: string[]
  hopsCovered: number
  ownerStatus?: number
  peerStatus?: number
  swapStatus?: number
  unauthenticatedStatus?: number
  swapUnapplied?: boolean
}

export interface AuthzResult {
  capture: string
  origin: string
  tested: number
  skipped: number
  findings: AuthzFindings[]
  summary: Record<Verdict, number>
}

const SUCCESS = new Set([200, 201, 202, 204, 206])

/** Mirror of inventory's `signal`: lower is stronger. Picks the most representative hop of an endpoint group. */
function signalScore(candidate: CandidateEndpoint): number {
  let score = 0
  if (candidate.ownerParameter) score -= 1_000_000
  if (candidate.mutation) score -= 100_000
  score -= Math.min(candidate.identifiers.length, 4) * 10_000
  if (candidate.bodyCaptured) score -= 1_000
  return score
}

/** One representative hop per endpoint group so a noisy capture does not multiply the probe count. */
export function pickRepresentatives(candidates: CandidateEndpoint[]): CandidateEndpoint[] {
  const byGroup = new Map<string, CandidateEndpoint>()
  for (const candidate of candidates) {
    const current = byGroup.get(candidate.group)
    if (!current || signalScore(candidate) < signalScore(current)) byGroup.set(candidate.group, candidate)
  }
  return [...byGroup.values()].sort((a, b) => a.hopId.localeCompare(b.hopId))
}

export function buildMatrix(candidates: CandidateEndpoint[], options?: { allowMutations?: boolean }): ProbeStep[] {
  const allowMutations = options?.allowMutations ?? false
  const steps: ProbeStep[] = []
  const owners = pickRepresentatives(candidates)
    .filter((candidate) => !candidate.mutation || allowMutations)
    .sort((a, b) => {
      if (!a.ownerParameter && b.ownerParameter) return 1
      if (a.ownerParameter && !b.ownerParameter) return -1
      return a.hopId.localeCompare(b.hopId)
    })
  for (const candidate of owners) {
    steps.push({ probeId: `${candidate.hopId}::baseline`, group: candidate.group, role: 'owner', kind: 'baseline', method: candidate.method, url: candidate.url, hopId: candidate.hopId })
    steps.push({ probeId: `${candidate.hopId}::peer`, group: candidate.group, role: 'peer', kind: 'identity-swap', method: candidate.method, url: candidate.url, hopId: candidate.hopId })
    if (candidate.method === 'GET') {
      steps.push({ probeId: `${candidate.hopId}::unauth`, group: candidate.group, role: 'unauthenticated', kind: 'unauthenticated', method: candidate.method, url: candidate.url, hopId: candidate.hopId })
    }
  }
  return steps
}

export interface MatrixPlan {
  capture: string
  origin?: string
  notice: string
  candidateCount: number
  endpoints: Array<{
    group: string
    hopId: string
    method: string
    pathTemplate: string
    ownerParameter: boolean
    mutation: boolean
    hopsCovered: number
    identifiers: Array<{ kind: string; name?: string; valueRedacted: boolean }>
    probes: Array<{ role: ProbeRole; kind: ProbeKind }>
  }>
}

export async function buildMatrixPlan(captureDirectory: string, options?: { allowMutations?: boolean; patterns?: IdentifierPattern[] }): Promise<MatrixPlan> {
  const result = await scanCapture(captureDirectory, options?.patterns ?? [])
  const candidates = result.candidates.filter((candidate) => !candidate.mutation || options?.allowMutations)
  const steps = buildMatrix(candidates, options?.allowMutations ? { allowMutations: true } : undefined)
  const covered = new Map<string, number>()
  for (const candidate of result.candidates) covered.set(candidate.group, (covered.get(candidate.group) ?? 0) + 1)
  const endpoints = pickRepresentatives(candidates).map((candidate) => {
    const probes = steps.filter((step) => step.hopId === candidate.hopId)
    return {
      group: candidate.group,
      hopId: candidate.hopId,
      method: candidate.method,
      pathTemplate: candidate.pathTemplate,
      ownerParameter: candidate.ownerParameter,
      mutation: candidate.mutation,
      hopsCovered: covered.get(candidate.group) ?? 1,
      identifiers: candidate.identifiers.map(({ kind, name }) => ({ kind, ...(name === undefined ? {} : { name }), valueRedacted: true })),
      probes: probes.map(({ role, kind }) => ({ role, kind })),
    }
  })
  return {
    capture: captureDirectory,
    ...(result.candidates.length > 0 ? { origin: new URL(result.candidates[0]!.url).origin } : {}),
    ...(result.patterns.length > 0 ? { customPatterns: result.patterns } : {}),
    notice: 'Dry run. Authorization differential matrix; no requests are sent and credential/identifier values are never printed.',
    candidateCount: endpoints.length,
    endpoints,
  }
}

/** Replace the deepest path object-reference with `swapValue`; returns `undefined` when nothing is swappable. */
export function swapUrl(plan: ReplayPlan, swapValue: string): string | undefined {
  const url = new URL(plan.url)
  const segments = decodeURIComponent(url.pathname).split('/')
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]!
    if (/^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/.test(segment) || /^\d+$/.test(segment) || /^[0-9a-fA-F]{24}$/.test(segment)) {
      segments[index] = swapValue
      url.pathname = segments.join('/')
      return url.href
    }
  }
  const parameters = [...url.searchParams.entries()]
  for (let index = parameters.length - 1; index >= 0; index -= 1) {
    const [name, value] = parameters[index]!
    if (/^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/.test(value) || /^\d+$/.test(value) || /(^|[._-])(id|uid|uuid|accountid|userid)(?![A-Za-z0-9])/i.test(name)) {
      url.searchParams.set(name, swapValue)
      return url.href
    }
  }
  return undefined
}

function coerceSwapValue(value: unknown, swapValue: string): string | number {
  if (typeof value === 'number') {
    const numeric = Number(swapValue)
    return Number.isNaN(numeric) ? swapValue : numeric
  }
  return swapValue
}

function rewriteObjectRefs(node: unknown, swapValue: string, references: Set<string>, changed: { value: boolean }): unknown {
  if (Array.isArray(node)) return node.map((item) => rewriteObjectRefs(item, swapValue, references, changed))
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const next = rewriteObjectRefs(value, swapValue, references, changed)
      if ((typeof value === 'string' || typeof value === 'number') && (isOwnerParameter(key) || references.has(String(value)))) {
        out[key] = coerceSwapValue(value, swapValue)
        changed.value = true
      } else {
        out[key] = next
      }
    }
    return out
  }
  return node
}

/** Rewrite owner parameter values / captured identifier values in a JSON request body. JSON only; returns `undefined` if nothing could be swapped. */
export async function swapRequestBody(capture: string, plan: ReplayPlan, swapValue: string, identifiers: Array<{ value: string }>): Promise<string | undefined> {
  if (plan.requestBody.status !== 'complete') return undefined
  const bytes = await readRequestBody(capture, plan.requestBody)
  if (!bytes) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { return undefined }
  const references = new Set(identifiers.map((identifier) => identifier.value))
  const changed = { value: false }
  const next = rewriteObjectRefs(parsed, swapValue, references, changed)
  return changed.value ? JSON.stringify(next) : undefined
}

function buildProbeHeaders(plan: ReplayPlan, role: ProbeRole, account?: PeerAccount): Headers {
  if (role === 'unauthenticated') return replayHeaders(plan, false)
  const headers = replayHeaders(plan, true)
  if (role === 'peer' && account) {
    for (const [name, value] of Object.entries(account.headers ?? {})) headers.set(name, value)
    if (account.cookie) headers.set('cookie', account.cookie)
    else headers.delete('cookie')
  }
  return headers
}

async function sampleFromExchange(capture: string, step: ProbeStep, account?: PeerAccount, bodyOverride?: string): Promise<EndpointSample> {
  const plan = await loadReplayPlan(capture, step.hopId)
  const url = step.url
  const requestBody = bodyOverride
    ? new TextEncoder().encode(bodyOverride)
    : plan.requestBody ? await readRequestBody(capture, plan.requestBody) : undefined
  const response = await fetch(url, {
    method: step.method,
    headers: buildProbeHeaders(plan, step.role, account),
    ...(requestBody ? { body: new Blob([Uint8Array.from(requestBody)]) } : {}),
    redirect: 'manual',
  })
  const buf = Buffer.from(await response.arrayBuffer())
  return {
    role: step.role,
    status: response.status,
    ...(response.headers.get('content-type') ? { mime: response.headers.get('content-type')! } : {}),
    bodyBytes: buf.byteLength,
    body: buf,
  }
}

export async function runAuthz(capture: string, options: AuthzOptions): Promise<AuthzResult> {
  if (!options.acknowledgeSideEffects) throw new Error('Running the authorization matrix requires --acknowledge-side-effects')
  const result = await scanCapture(capture, options.patterns ?? [])
  if (result.candidates.length === 0) {
    return { capture, origin: 'n/a', tested: 0, skipped: 0, findings: [], summary: { leak: 0, possible: 0, forbidden: 0, ambiguous: 0, unreached: 0 } }
  }
  const origin = options.allowOrigin && new URL(options.allowOrigin).origin
  const allowed = new URL(origin ?? result.candidates[0]!.url).origin
  for (const candidate of result.candidates) {
    if (new URL(candidate.url).origin !== allowed) {
      throw new Error(`Target ${candidate.group} is outside the allowed origin ${allowed}`)
    }
  }

  const candidates = pickRepresentatives(result.candidates).filter((candidate) => (
    (candidate.method === 'GET' || options.allowMutations)
    && (!options.targets || options.targets.includes(candidate.group))
  ))
  const coveredByGroup = new Map<string, number>()
  for (const candidate of result.candidates) coveredByGroup.set(candidate.group, (coveredByGroup.get(candidate.group) ?? 0) + 1)

  const findings: AuthzFindings[] = []
  const skipped = result.candidates.length - candidates.length

  for (const candidate of candidates) {
    const plan = await loadReplayPlan(capture, candidate.hopId)
    const probes: Array<{ role: ProbeRole; kind: ProbeKind; url: string; body?: string; swapUnapplied?: boolean }> = [
      { role: 'owner', kind: 'baseline', url: plan.url },
    ]
    if (options.peerAccount) probes.push({ role: 'peer', kind: 'identity-swap', url: plan.url })
    if (candidate.method === 'GET') probes.push({ role: 'unauthenticated', kind: 'unauthenticated', url: plan.url })
    if (options.swapObjectValue && options.peerAccount) {
      if (candidate.method === 'GET') {
        const swapped = swapUrl(plan, options.swapObjectValue)
        if (swapped) probes.push({ role: 'peer', kind: 'object-swap', url: swapped })
        else probes.push({ role: 'peer', kind: 'object-swap', url: plan.url, swapUnapplied: true })
      } else if (options.allowMutations) {
        const swappedBody = await swapRequestBody(capture, plan, options.swapObjectValue, candidate.identifiers)
        if (swappedBody) probes.push({ role: 'peer', kind: 'object-swap', url: plan.url, body: swappedBody })
        else probes.push({ role: 'peer', kind: 'object-swap', url: plan.url, swapUnapplied: true })
      }
    }

    const samples: Partial<Record<ProbeRole, EndpointSample>> = {}
    let peerIdentity: EndpointSample | undefined
    let swap: EndpointSample | undefined
    let swapUnapplied = false
    for (const probe of probes) {
      if (probe.swapUnapplied) { swapUnapplied = true; continue }
      const step: ProbeStep = {
        probeId: `${candidate.hopId}::${probe.kind}`,
        group: candidate.group,
        role: probe.role,
        kind: probe.kind,
        method: candidate.method,
        url: probe.url,
        hopId: candidate.hopId,
      }
      const sample = await sampleFromExchange(capture, step, options.peerAccount, probe.body)
      if (probe.kind === 'object-swap') swap = sample
      else if (probe.role === 'peer') peerIdentity = sample
      else samples[probe.role] = sample
    }
    if (peerIdentity) samples.peer = peerIdentity

    const decision = classifyProbe(samples)
    const swapStatus = swap?.status
    if (decision.verdict !== 'leak' && swap && SUCCESS.has(swap.status)) {
      decision.verdict = 'leak'
      decision.rationale.push(`object-swap probe reached a ${swap.status} response for a peer-supplied object reference`)
    }
    if (swapUnapplied) decision.rationale.push('no swappable object reference found; object-swap probe skipped')
    findings.push({
      group: candidate.group,
      hopId: candidate.hopId,
      method: candidate.method,
      verdict: decision.verdict,
      rationale: decision.rationale,
      hopsCovered: coveredByGroup.get(candidate.group) ?? 1,
      ...(swapUnapplied ? { swapUnapplied: true } : {}),
      ...(samples.owner ? { ownerStatus: samples.owner.status } : {}),
      ...(peerIdentity ? { peerStatus: peerIdentity.status } : {}),
      ...(swap ? { swapStatus: swap.status } : {}),
      ...(samples.unauthenticated ? { unauthenticatedStatus: samples.unauthenticated.status } : {}),
    })
  }

  const summary: Record<Verdict, number> = { leak: 0, possible: 0, forbidden: 0, ambiguous: 0, unreached: 0 }
  for (const finding of findings) summary[finding.verdict] += 1

  return { capture, origin: allowed, tested: candidates.length, skipped, findings, summary }
}

export function summarizeFindings(findings: AuthzFindings[]): Record<Verdict, number> {
  const summary: Record<Verdict, number> = { leak: 0, possible: 0, forbidden: 0, ambiguous: 0, unreached: 0 }
  for (const finding of findings) summary[finding.verdict] += 1
  return summary
}

export async function loadPeerAccount(path: string | undefined): Promise<PeerAccount | undefined> {
  if (!path) return undefined
  const value = JSON.parse(await readFile(resolve(path), 'utf8')) as Partial<PeerAccount>
  if (!value.name || typeof value.name !== 'string') throw new Error('Peer account file must include a name')
  return {
    name: value.name,
    ...(value.headers && typeof value.headers === 'object' ? { headers: value.headers as Record<string, string> } : {}),
    ...(value.cookie ? { cookie: String(value.cookie) } : {}),
  }
}