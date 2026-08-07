export type IdentifierKind = 'path' | 'query' | 'body'

/** Nominal object-reference categories recognized for authorization triage. */
export type IdCategory = 'uuid' | 'mongoid' | 'sha1' | 'sha256' | 'hash' | 'numeric' | 'slug'

export interface IdentifierPattern {
  category: IdCategory
  label: string
  /** Matcher returns every distinct normalized object-reference it finds in `value`. */
  match(value: string): string[]
}

function hexRuns(value: string, length: number): string[] {
  const result: string[] = []
  const regex = new RegExp(`(?<![0-9a-fA-F])[0-9a-fA-F]{${length}}(?![0-9a-fA-F])`, 'g')
  for (const match of value.matchAll(regex)) result.push(match[0].toLowerCase())
  return result
}

export const IDENTIFIER_PATTERNS: IdentifierPattern[] = [
  {
    category: 'uuid',
    label: 'UUID',
    match: (value: string) => {
      const result: string[] = []
      const regex = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi
      for (const match of value.matchAll(regex)) result.push(match[0].toLowerCase())
      return result
    },
  },
  {
    category: 'mongoid',
    label: '24-digit hex id',
    match: (value: string) => hexRuns(value, 24),
  },
  {
    category: 'sha1',
    label: '40-hex hash id',
    match: (value: string) => hexRuns(value, 40),
  },
  {
    category: 'sha256',
    label: '64-hex hash id',
    match: (value: string) => hexRuns(value, 64),
  },
  {
    category: 'hash',
    label: 'hex hash id (16-32)',
    match: (value: string) => {
      const result: string[] = []
      for (const length of [16, 8]) result.push(...hexRuns(value, length))
      return [...new Set(result)]
    },
  },
  {
    category: 'numeric',
    label: 'numeric id',
    match: (value: string) => {
      const result: string[] = []
      const regex = /(?<![0-9-])(?:0|[1-9][0-9]{2,})(?![0-9])/g
      for (const match of value.matchAll(regex)) result.push(match[0])
      return result
    },
  },
  {
    category: 'slug',
    label: 'opaque slug id',
    match: (value: string) => {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,}$/.test(value)) return []
      if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(value)) return []
      if (/^\d{1,2}[-:]\d{2}([-:]\d{2})?/.test(value)) return []
      // Slugs encode ownership often enough to triage but never assert meaning.
      return [value]
    },
  },
]

export interface IdentifierOccurrence {
  kind: IdentifierKind
  name?: string
  value: string
  category: IdCategory
  label: string
}

/** Compile a user-supplied regex into an identifier matcher. A named (?<id>...) group selects the value; otherwise the whole match is used. */
export function compileCustomPattern(source: string, label = 'custom'): IdentifierPattern {
  const slashClose = source.startsWith('/') && source.lastIndexOf('/') > 0
  let body = slashClose ? source.slice(1, source.lastIndexOf('/')) : source
  let flags = ''
  if (slashClose && source.lastIndexOf('/') < source.length - 1) {
    flags = source.slice(source.lastIndexOf('/') + 1).replace(/[^gimsuy]/g, '')
  }
  let regex: RegExp
  try { regex = new RegExp(body, flags.includes('g') ? flags : `${flags}g`) }
  catch (error) { throw new Error(`Invalid custom IDOR pattern ${JSON.stringify(source)}: ${(error as Error).message}`) }
  const hasIdGroup = /\(\?<id>/.test(body)
  const combined = flags.includes('g') ? flags : `${flags}g`
  return {
    category: 'slug',
    label,
    match: (value: string) => {
      const found: string[] = []
      const matcher = new RegExp(regex.source, combined)
      for (const match of value.matchAll(matcher)) {
        const candidate = hasIdGroup ? (match.groups?.id ?? match[0]) : match[0]
        if (!candidate || candidate.length < 2) continue
        found.push(candidate)
      }
      return [...new Set(found)]
    },
  }
}

/**
 * Ownership implies the parameter NAME carries identity semantics regardless of shape.
 * Order in OWNER_NAME matters: strongest matches are prioritized for triage.
 */
const OWNER_HINT = /(^|[.__-])(id|uuid|guid|uid|oid|accountid|userid|customerid|clientid|ownerid|entityid|itemid|resourceid|documentid|reportid|queueid|objectid)(?![A-Za-z0-9])/i
const SECURITY_HINT = /(password|secret|token|session|csrf|jwt|apikey|api[_-]?key|credential|nonce|authorization|cookie)/i

export function isOwnerParameter(name: string): boolean {
  return OWNER_HINT.test(name) && !SECURITY_HINT.test(name)
}

export function isSecurityParameter(name: string): boolean {
  return SECURITY_HINT.test(name)
}