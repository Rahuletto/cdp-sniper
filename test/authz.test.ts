import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isOwnerParameter, isSecurityParameter, IDENTIFIER_PATTERNS, compileCustomPattern } from '../src/authz/patterns'
import { analyzeUrl, buildPathTemplate, scanCapture } from '../src/authz/inventory'
import { analyzeSample, classifyProbe, type EndpointSample } from '../src/authz/differential'
import { buildMatrixPlan, loadPeerAccount } from '../src/authz/matrix'

function sample(role: EndpointSample['role'], status: number, body?: string): EndpointSample {
  return {
    role,
    status,
    ...(body === undefined ? {} : { body: new TextEncoder().encode(body), bodyBytes: body.length }),
  }
}

describe('identifier patterns', () => {
  test('extracts UUID, numeric, and hex identifiers', () => {
    const uuid = IDENTIFIER_PATTERNS.find((p) => p.category === 'uuid')!
    const numeric = IDENTIFIER_PATTERNS.find((p) => p.category === 'numeric')!
    const mongoid = IDENTIFIER_PATTERNS.find((p) => p.category === 'mongoid')!
    expect(uuid.match('users/123e4567-e89b-12d3-a456-426614174000')).toEqual(['123e4567-e89b-12d3-a456-426614174000'])
    expect(numeric.match('/orders/1001')).toEqual(['1001'])
    expect(numeric.match('day=7')).toEqual([])
    expect(numeric.match('count=12')).toEqual([])
    expect(mongoid.match('507f1f77bcf86cd799439011')).toEqual(['507f1f77bcf86cd799439011'])
  })

  test('does not treat security parameters as owner hints', () => {
    expect(isOwnerParameter('userId')).toBe(true)
    expect(isOwnerParameter('account_id')).toBe(true)
    expect(isOwnerParameter('access_token')).toBe(false)
    expect(isSecurityParameter('Authorization')).toBe(true)
  })

  test('compiles a user-supplied regex with a named id group', () => {
    const pattern = compileCustomPattern('user-(?<id>\\d+)')
    expect(pattern.match('/v1/user-10001')).toEqual(['10001'])
    expect(pattern.match('/v1/order-abc')).toEqual([])
  })
})

describe('url analysis', () => {
  test('buildPathTemplate masks object ids', () => {
    expect(buildPathTemplate('/api/users/10001/profile')).toBe('/api/users/{id}/profile')
    expect(buildPathTemplate('/api/reports/123e4567-e89b-12d3-a456-426614174000')).toBe('/api/reports/{id}')
  })

  test('analyzeUrl finds path and query object references', () => {
    const { identifiers, pathTemplate } = analyzeUrl('https://api.example.com/users/1001?client=abc')
    expect(pathTemplate).toBe('/users/{id}')
    expect(identifiers.some((i) => i.kind === 'path' && i.value === '1001')).toBe(true)
  })
})

describe('capture inventory scan', () => {
  async function stubCapture(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'battleship-authz-'))
    await mkdir(join(root, 'agent'), { recursive: true })
    const rows = [
      { hopId: 'a:0', method: 'GET', url: 'https://api.example.com/users/1001', status: 200, mimeType: 'application/json', requestBody: { status: 'none' }, body: { status: 'complete' } },
      { hopId: 'b:0', method: 'DELETE', url: 'https://api.example.com/orders/1002', status: 200, mimeType: 'application/json', requestBody: { status: 'none' }, body: { status: 'complete' } },
      { hopId: 'c:0', method: 'GET', url: 'https://api.example.com/static/app.js', status: 200, mimeType: 'text/javascript', requestBody: { status: 'none' }, body: { status: 'complete' }, resourceType: 'Script' },
      { hopId: 'd:0', method: 'GET', url: 'https://api.example.com/login', status: 200, mimeType: 'text/html', requestBody: { status: 'none' }, body: { status: 'complete' } },
    ]
    await writeFile(join(root, 'agent/requests.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
    return root
  }

  test('discovers object-ID endpoints and ignores assets', async () => {
    const root = await stubCapture()
    try {
      const result = await scanCapture(root)
      const groups = result.candidates.map((c) => c.group)
      expect(groups).toContain('GET https://api.example.com/users/{id}')
      expect(groups).toContain('DELETE https://api.example.com/orders/{id}')
      expect(groups).not.toContain('GET https://api.example.com/static/app.js')
      expect(groups).not.toContain('GET https://api.example.com/login')
      const user = result.candidates.find((c) => c.group.startsWith('GET'))
      expect(user?.ownerParameter).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('authorization differential', () => {
  test('flags identical object leaks under a different identity', () => {
    const decision = classifyProbe({
      owner: sample('owner', 200, '{"id":1001,"email":"alice@example.com"}'),
      peer: sample('peer', 200, '{"id":1001,"email":"alice@example.com"}'),
    })
    expect(decision.verdict).toBe('leak')
  })

  test('classifies a properly forbidden resource', () => {
    const decision = classifyProbe({
      owner: sample('owner', 200, '{"id":1001}'),
      peer: sample('peer', 403, '{"error":"forbidden"}'),
    })
    expect(decision.verdict).toBe('forbidden')
  })

  test('flags same-schema responses as possible when values differ', () => {
    const decision = classifyProbe({
      owner: sample('owner', 200, '{"id":1001,"balance":99.5}'),
      peer: sample('peer', 200, '{"id":5150,"balance":0}'),
    })
    expect(['possible', 'leak']).toContain(decision.verdict)
  })

  test('returns ambiguous when the owner baseline is denied', () => {
    const decision = classifyProbe({
      owner: sample('owner', 401, '{"error":"unauthorized"}'),
      peer: sample('peer', 200, '{"id":1001}'),
    })
    expect(decision.verdict).toBe('ambiguous')
    expect(analyzeSample(sample('peer', 200, '[]')).json).toBe(true)
  })
})

describe('matrix planning and accounts', () => {
  test('builds a dry-run differential plan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'authz-plan-'))
    await mkdir(join(root, 'agent'), { recursive: true })
    await writeFile(join(root, 'agent/requests.jsonl'), JSON.stringify({ hopId: 'a:0', method: 'GET', url: 'https://api.example.com/users/1001', status: 200, requestBody: { status: 'none' }, body: { status: 'complete' } }) + '\n')
    try {
      const plan = await buildMatrixPlan(root)
      expect(plan.endpoints.length).toBe(1)
      expect(plan.endpoints[0]!.probes.map((p) => p.role).sort().join(',')).toBe('owner,peer,unauthenticated')
      expect(plan.notice).toContain('Dry run')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('loads a peer account and rejects empty files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'authz-acct-'))
    const file = join(root, 'account.json')
    await writeFile(file, JSON.stringify({ name: 'attacker', cookie: 'session=abc', headers: { 'X-API-Key': 'k' } }))
    try {
      const account = await loadPeerAccount(file)
      expect(account?.name).toBe('attacker')
      expect(account?.cookie).toBe('session=abc')
      await writeFile(join(root, 'empty.json'), '{}')
      await expect(loadPeerAccount(join(root, 'empty.json'))).rejects.toThrow('name')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})