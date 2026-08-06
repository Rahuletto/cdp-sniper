import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { loadReplayPlan, replayHeaders, readRequestBody, type ReplayPlan } from '../replay'
import { classifyProbe, type EndpointSample, type Verdict } from './differential'
import { scanCapture, type CandidateEndpoint } from './inventory'
import type { IdentifierPattern } from './patterns'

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
  ownerStatus?: number
  peerStatus?: number
  swapStatus?: number
  unauthenticatedStatus?: number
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

export function buildMatrix(candidates: CandidateEndpoint[], options?: { allowMutations?: boolean }): ProbeStep[] {
  const allowMutations = options?.allowMutations ?? false
  const steps: ProbeStep[] = []
  const owners = candidates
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
    identifiers: Array<{ kind: string; name?: string; valueRedacted: boolean }>
    probes: Array<{ role: ProbeRole; kind: ProbeKind }>
  }>
}

export async function buildMatrixPlan(captureDirectory: string, options?: { allowMutations?: boolean; patterns?: IdentifierPattern[] }): Promise<MatrixPlan> {
  const result = await scanCapture(captureDirectory, options?.patterns ?? [])
  const candidates = result.candidates.filter((candidate) => !candidate.mutation || options?.allowMutations)
  const steps = buildMatrix(candidates, options?.allowMutations ? { allowMutations: true } : undefined)
  const endpoints = candidates.map((candidate) => {
    const probes = steps.filter((step) => step.hopId === candidate.hopId)
    return {
      group: candidate.group,
      hopId: candidate.hopId,
      method: candidate.method,
      pathTemplate: candidate.pathTemplate,
      ownerParameter: candidate.ownerParameter,
      mutation: candidate.mutation,
      identifiers: candidate.identifiers.map(({ kind, name }) => ({ kind, ...(name === undefined ? {} : { name }), valueRedacted: true })),
      probes: probes.map(({ role, kind }) => ({ role, kind })),
    }
  })
  return {
    capture: captureDirectory,
    ...(result.candidates.length > 0 ? { origin: new URL(result.candidates[0]!.url).origin } : {}),
    ...(result.patterns.length > 0 ? { customPatterns: result.patterns } : {}),
    notice: 'Dry run. Authorization differential matrix; no requests are sent and credential/identifier values are never printed.',
    candidateCount: candidates.length,
    endpoints,
  }
}

export function swapUrl(plan: ReplayPlan, swapValue: string): string {
  const url = new URL(plan.url)
  const segments = decodeURIComponent(url.pathname).split('/')
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]!
    if (/^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/.test(segment) || /^\d+$/.test(segment)) {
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
  return plan.url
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

async function sampleFromExchange(capture: string, step: ProbeStep, account?: PeerAccount, objectSwap?: string): Promise<EndpointSample> {
  const plan = await loadReplayPlan(capture, step.hopId)
  const url = step.kind === 'object-swap' && objectSwap ? swapUrl(plan, objectSwap) : plan.url
  const requestBody = plan.requestBody ? await readRequestBody(capture, plan.requestBody) : undefined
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

  const candidates = result.candidates.filter((candidate) => (
    (candidate.method === 'GET' || options.allowMutations)
    && (!options.targets || options.targets.includes(candidate.group))
  ))

  const findings: AuthzFindings[] = []
  let skipped = result.candidates.length - candidates.length

  for (const candidate of candidates) {
    const probes: Array<{ role: ProbeRole; kind: ProbeKind }> = [
      { role: 'owner', kind: 'baseline' },
    ]
    if (options.peerAccount) probes.push({ role: 'peer', kind: 'identity-swap' })
    if (candidate.method === 'GET') probes.push({ role: 'unauthenticated', kind: 'unauthenticated' })
    if (options.swapObjectValue && candidate.method === 'GET' && options.peerAccount) {
      probes.push({ role: 'peer', kind: 'object-swap' })
    }

    const samples: Partial<Record<ProbeRole, EndpointSample>> = {}
    let peerIdentity: EndpointSample | undefined
    let swap: EndpointSample | undefined
    for (const { role, kind } of probes) {
      const step: ProbeStep = {
        probeId: `${candidate.hopId}::${kind}`,
        group: candidate.group,
        role,
        kind,
        method: candidate.method,
        url: candidate.url,
        hopId: candidate.hopId,
      }
      const sample = await sampleFromExchange(capture, step, options.peerAccount, kind === 'object-swap' ? options.swapObjectValue : undefined)
      if (kind === 'object-swap') swap = sample
      else if (role === 'peer') peerIdentity = sample
      else samples[role] = sample
    }
    if (peerIdentity) samples.peer = peerIdentity

    const decision = classifyProbe(samples)
    const swapStatus = swap?.status
    if (decision.verdict !== 'leak' && swap && SUCCESS.has(swap.status)) {
      decision.verdict = 'leak'
      decision.rationale.push(`object-swap probe reached a ${swap.status} response for a peer-supplied object reference`)
    }
    findings.push({
      group: candidate.group,
      hopId: candidate.hopId,
      method: candidate.method,
      verdict: decision.verdict,
      rationale: decision.rationale,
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