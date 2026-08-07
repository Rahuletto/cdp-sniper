import { createHash } from 'node:crypto'

export interface EndpointSample {
  role: 'owner' | 'peer' | 'unauthenticated'
  status: number
  mime?: string
  bodyBytes?: number
  body?: Uint8Array
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export interface ParsedSample {
  status: number
  json: boolean
  keys: string[]
  leafCount: number
  dataHash: string
  empty: boolean
}

function parseLeafs(value: unknown, out: string[]): void {
  if (value === null || value === undefined) { out.push('null'); return }
  const t = typeof value
  if (t === 'object') {
    if (Array.isArray(value)) { value.forEach((item) => parseLeafs(item, out)); return }
    for (const [, child] of Object.entries(value)) parseLeafs(child, out)
    return
  }
  out.push(typeof value === 'string' ? `s:${value}` : `${t.replace(/^./, (c) => c.toUpperCase())}:${String(value)}`)
}

function scalarHash(json: unknown): string {
  const leaves: string[] = []
  parseLeafs(json, leaves)
  return sha256(leaves.join('|'))
}

function leafCount(json: unknown): number {
  const leaves: string[] = []
  parseLeafs(json, leaves)
  return leaves.length
}

export function analyzeSample(sample: EndpointSample): ParsedSample {
  let json: unknown
  let jsonOk = false
  let keys: string[] = []
  let data = ''
  let empty = false
  if (sample.bodyBytes !== undefined && sample.bodyBytes === 0) empty = true
  if (sample.body !== undefined && sample.body.byteLength > 0) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(sample.body)
      json = JSON.parse(text)
      jsonOk = true
      keys = json !== null && typeof json === 'object' && !Array.isArray(json)
        ? Object.keys(json as Record<string, unknown>).sort()
        : []
      data = scalarHash(json)
      empty = Object.keys(json as Record<string, unknown>).length === 0
    } catch {
      const text = Buffer.from(sample.body).toString('utf-8')
      data = sha256(text.replace(/\s+/g, ''))
      empty = text.trim().length === 0
    }
  }
  return { status: sample.status, json: jsonOk, keys, leafCount: jsonOk ? leafCount(json) : 0, dataHash: data, empty }
}

export type Verdict = 'leak' | 'possible' | 'forbidden' | 'ambiguous' | 'unreached'

export interface ProbeDecision {
  verdict: Verdict
  rationale: string[]
  owner?: ParsedSample | undefined
  peer?: ParsedSample | undefined
  unauthenticated?: ParsedSample | undefined
}const SUCCESS = new Set([200, 201, 202, 204, 206])
const UNAUTHORIZED = new Set([401, 403])
const GENERIC_ENVELOPE = new Set(['message', 'status', 'success', 'ok', 'error', 'code', 'detail', 'msg', 'reason'])

/** Bodies whose only fields are generic success/error envelope keys cannot establish an object leak. */
function isGenericEnvelope(keys: string[]): boolean {
  if (keys.length === 0 || keys.length > 2) return false
  return keys.every((key) => GENERIC_ENVELOPE.has(key.toLowerCase()))
}

export function classifyProbe(samples: { owner?: EndpointSample; peer?: EndpointSample; unauthenticated?: EndpointSample }): ProbeDecision {
  const rationale: string[] = []
  const owner = samples.owner ? analyzeSample(samples.owner) : undefined
  const peer = samples.peer ? analyzeSample(samples.peer) : undefined
  const unauth = samples.unauthenticated ? analyzeSample(samples.unauthenticated) : undefined

  if (!owner) {
    return { verdict: 'unreached', rationale: ['owner probe missing'], peer, unauthenticated: unauth }
  }
  if (!SUCCESS.has(owner.status)) {
    rationale.push(`owner request returned ${owner.status}; access-control baseline cannot be established`)
    return { verdict: 'ambiguous', rationale, owner, peer, unauthenticated: unauth }
  }
  const other = peer ?? unauth
  if (!other) {
    rationale.push('no peer/unauthenticated probe to compare')
    return { verdict: 'ambiguous', rationale, owner, peer, unauthenticated: unauth }
  }
  if (UNAUTHORIZED.has(other.status)) {
    rationale.push(`peer/unauthenticated correctly denied with ${other.status}`)
    return { verdict: 'forbidden', rationale, owner, peer, unauthenticated: unauth }
  }
  if (!SUCCESS.has(other.status)) {
    rationale.push(`peer/unauthenticated returned ${other.status} (no object data observed)`)
    return { verdict: 'ambiguous', rationale, owner, peer, unauthenticated: unauth }
  }

  if (other.json && owner.json) {
    if (other.dataHash === owner.dataHash && !other.empty) {
      if (isGenericEnvelope(owner.keys) || isGenericEnvelope(other.keys)) {
        rationale.push('identical generic envelope returned to a different identity (no distinct object data observed)')
        return { verdict: 'possible', rationale, owner, peer, unauthenticated: unauth }
      }
      rationale.push(`identical ${other.keys.length}-key object surfaced under a different identity`)
      return { verdict: 'leak', rationale, owner, peer, unauthenticated: unauth }
    }
    if (other.keys.length > 0 && owner.keys.length > 0 && sameKeys(owner.keys, other.keys)) {
      rationale.push('same response schema returned to a different identity (object schema leaked, values differ)')
      return { verdict: 'possible', rationale, owner, peer, unauthenticated: unauth }
    }
    rationale.push('owner and peer returned distinct objects/scopes')
    return { verdict: 'ambiguous', rationale, owner, peer, unauthenticated: unauth }
  }
  if (!other.empty && owner.empty === false) {
    rationale.push('a non-empty response body was returned to a different identity')
    return { verdict: 'possible', rationale, owner, peer, unauthenticated: unauth }
  }
  rationale.push('identical success status with separately-styled content')
  return { verdict: 'ambiguous', rationale, owner, peer, unauthenticated: unauth }
}

function sameKeys(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  return a.every((key, index) => key === b[index])
}