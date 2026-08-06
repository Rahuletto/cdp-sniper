import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { body, exchange, requests, source } from '../src/query'

const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function capture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cdp-query-test-'))
  temporaryPaths.push(root)
  await Promise.all([
    mkdir(join(root, 'agent'), { recursive: true }),
    mkdir(join(root, 'network/bodies'), { recursive: true }),
    mkdir(join(root, 'sources/scripts'), { recursive: true }),
  ])
  await writeFile(join(root, 'agent/requests.jsonl'), [
    { hopId: 'hop-1', method: 'GET', url: 'https://example.com/api?token=secret', status: 200, body: { status: 'complete' }, initiator: { stack: { callFrames: [{ url: 'https://example.com/app.js?key=secret' }] } } },
    { hopId: 'hop-2', method: 'POST', url: 'https://example.com/api', status: 201, body: { status: 'bodyless' } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n')
  await writeFile(join(root, 'network/bodies/body.txt'), 'abcdefghij')
  await writeFile(join(root, 'network/body-map.jsonl'), `${JSON.stringify({ hopId: 'hop-1', body: { status: 'complete', path: 'network/bodies/body.txt', bytes: 10 } })}\n`)
  await writeFile(join(root, 'network/exchanges.jsonl'), `${JSON.stringify({ hopId: 'hop-1', url: 'https://example.com/api?token=secret', requestHeaders: { 'Content-Type': 'application/json', 'X-Custom-Session': 'secret' }, requestBody: { status: 'none' } })}\n`)
  await writeFile(join(root, 'sources/scripts/app.js'), 'const answer = 42;')
  await writeFile(join(root, 'agent/scripts.jsonl'), [
    { scriptId: '7', url: 'https://example.com/app.js?key=secret', sourceMapUrl: 'https://cdn.example.com/app.map?signature=secret', path: 'sources/scripts/app.js', bytes: 18 },
    { scriptId: '8', url: 'data:text/javascript,secret', sourceMapUrl: 'inline', path: 'sources/scripts/app.js', bytes: 18 },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n')
  return root
}

describe('capture query', () => {
  test('pages request summaries and redacts URL values recursively', async () => {
    const root = await capture()
    const first = await requests(root, { limit: 1 }) as any
    expect(first.nextOffset).toBe(1)
    expect(first.rows[0].url).toEqual({ value: 'https://example.com/api', queryParameters: ['token'], valuesRedacted: true })
    expect(JSON.stringify(first)).not.toContain('secret')

    const second = await requests(root, { limit: 1, offset: first.nextOffset }) as any
    expect(second.rows[0]).toMatchObject({ hopId: 'hop-2', method: 'POST' })
  })

  test('returns bounded body and source slices with continuation offsets', async () => {
    const root = await capture()
    const bodyResult = await body(root, 'hop-1', { maxBytes: 4 }) as any
    expect(bodyResult.slice).toMatchObject({ content: 'abcd', returnedBytes: 4, truncated: true, nextOffset: 4 })

    const sourceResult = await source(root, '7', { offset: 6, maxBytes: 6 }) as any
    expect(sourceResult.slice).toMatchObject({ content: 'answer', offset: 6, returnedBytes: 6 })
    expect(JSON.stringify(sourceResult.script)).not.toContain('secret')
    expect(sourceResult.script.sourceMapUrl).toEqual({ value: 'https://cdn.example.com/app.map', queryParameters: ['signature'], valuesRedacted: true })

    const dataSource = await source(root, '8') as any
    expect(dataSource.script).toMatchObject({ url: { scheme: 'data:', valuesRedacted: true }, sourceMapUrl: 'inline' })
    expect(JSON.stringify(dataSource.script)).not.toContain('secret')
  })

  test('redacts custom credential-like headers from exchanges by default', async () => {
    const root = await capture()
    const result = await exchange(root, 'hop-1') as any
    expect(result.requestHeaders).toEqual({ 'Content-Type': 'application/json', 'X-Custom-Session': '[redacted]' })
    expect(JSON.stringify(result)).not.toContain('secret')
  })
})
