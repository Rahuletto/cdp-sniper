import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeAgentReport } from '../src/agent-report'
import type { ActionCapture } from '../src/action-capture'
import { ArtifactStore } from '../src/artifact-store'
import type { CdpClient } from '../src/cdp'
import { writeContextIndexes } from '../src/context-index'
import type { RequestSummary } from '../src/network-capture'
import { NetworkCapture } from '../src/network-capture'
import { SourceCapture } from '../src/source-capture'

const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function temporaryStore(): Promise<ArtifactStore> {
  const path = await mkdtemp(join(tmpdir(), 'cdp-scavenge-test-'))
  temporaryPaths.push(path)
  return ArtifactStore.create(path, 'https://example.com/')
}

describe('agent evidence', () => {
  test('refuses to finalize while a content writer is active', async () => {
    const store = await temporaryStore()
    const writer = await store.createContentWriter('network/bodies', '.bin')
    await writer.append(Buffer.from('pending'))

    await expect(store.finalize()).rejects.toThrow('active content writer')
    expect(await Bun.file(store.path('manifest.json')).exists()).toBe(false)
    await expect(writer.append(Buffer.from('late'))).rejects.toThrow('sealed')
    await writer.discard()
  })

  test('indexes request initiators and explicitly reports missing bodies', async () => {
    const store = await temporaryStore()
    const network = new NetworkCapture({} as CdpClient, store)
    network.handle('Network.requestWillBeSent', {
      requestId: 'request-1',
      request: { url: 'https://api.example.com/users', method: 'POST', hasPostData: true },
      type: 'Fetch',
      initiator: { type: 'script', stack: { callFrames: [{ url: 'https://example.com/app.js', lineNumber: 4 }] } },
    }, 'session-1')
    network.handle('Network.responseReceived', {
      requestId: 'request-1',
      response: { status: 200, statusText: 'OK', mimeType: 'application/json', protocol: 'h2' },
    }, 'session-1')
    const sources = { summaries: () => [] } as unknown as SourceCapture
    const actions = { summary: () => ({ count: 0, navigationCount: 0, byType: {}, path: 'actions/events.jsonl', navigationPath: 'actions/navigations.jsonl', valuesRedacted: true }) } as unknown as ActionCapture

    await writeAgentReport(store, network, sources, actions)

    const index = await Bun.file(store.path('agent/index.json')).json()
    expect(index.completeness.bodyCoverage).toEqual({ eligible: 1, captured: 0, missing: 1 })
    expect(index.requests[0]).toMatchObject({
      requestId: 'request-1',
      method: 'POST',
      status: 200,
      requestBody: { status: 'pending' },
      initiator: { type: 'script' },
    })
    expect(index.hosts).toEqual(['api.example.com'])

    await store.finalize()
    const manifest = await Bun.file(store.path('manifest.json')).json()
    expect(manifest.schemaVersion).toBe(2)
    const inspection = Bun.spawn([
      'bun',
      join(process.cwd(), '.agents/skills/analyzing-cdp-captures/scripts/inspect.ts'),
      store.root,
      '--verify',
    ], { stdout: 'pipe', stderr: 'pipe' })
    expect(await inspection.exited).toBe(0)
  })

  test('preserves inline source maps and links them to captured scripts', async () => {
    const store = await temporaryStore()
    const sourceMap = JSON.stringify({ version: 3, sources: ['src/app.ts'], names: [], mappings: '' })
    const client = {
      send: async (method: string) => {
        if (method === 'Debugger.getScriptSource') return { scriptSource: 'console.log("captured")' }
        throw new Error(`Unexpected CDP command: ${method}`)
      },
    } as unknown as CdpClient
    const sources = new SourceCapture(client, store)

    sources.handle('Debugger.scriptParsed', {
      scriptId: '42',
      url: 'https://example.com/app.js',
      sourceMapURL: `data:application/json;base64,${Buffer.from(sourceMap).toString('base64')}`,
    }, 'session-1')
    await sources.drain()

    const [summary] = sources.summaries()
    expect(summary?.sourceMapUrl).toBe('inline')
    expect(summary?.sourceMapPath).toMatch(/^sources\/maps\/[a-f0-9]{64}\.map$/)
    expect(await readFile(store.path(summary!.sourceMapPath!), 'utf8')).toBe(sourceMap)
  })

  test('builds bounded endpoint, dependency, route, and code-signal leads with provenance', async () => {
    const store = await temporaryStore()
    const scriptPath = await store.write('sources/scripts/test.js', `const route = '/api/users/123?token=secret'; element.innerHTML = value`)
    const sourceMapPath = await store.writeJson('sources/maps/test.map', {
      version: 3,
      sources: ['webpack:///./node_modules/@scope/library/index.js'],
      mappings: '',
    })
    await store.appendJsonl('trace/events.jsonl', { value: [
      { cat: 'blink.user_timing', name: 'navigationStart', ph: 'R', ts: 1_000, pid: 1, tid: 2 },
      { cat: 'devtools.timeline', name: 'RunTask', ph: 'X', ts: 2_000, dur: 60_000, pid: 1, tid: 2 },
    ] })
    await store.flush()
    const request: RequestSummary = {
      hopId: 'session:1:0',
      chainId: 'session:1',
      hopIndex: 0,
      sessionId: 'session',
      requestId: '1',
      url: 'https://example.com/api/users/550e8400-e29b-41d4-a716-446655440000?token=secret',
      method: 'GET',
      status: 200,
      completion: 'finished',
      requestBody: { status: 'none' },
      body: { status: 'complete', source: 'stream', path: 'network/bodies/hash.json', bytes: 2 },
    }

    const summary = await writeContextIndexes(store, [request], [{
      scriptId: '1',
      url: 'https://example.com/app.js',
      path: scriptPath,
      bytes: 57,
      sourceMapPath,
    }])

    expect(summary).toMatchObject({
      endpoints: { count: 1 },
      dependencies: { count: 1 },
      codeSignals: { count: 1 },
      sourceRoutes: { count: 1 },
      trace: { available: true, eventCount: 2 },
    })
    const endpoints = await Bun.file(store.path(summary.endpoints.path)).json()
    expect(endpoints.leads[0]).toMatchObject({ pathTemplate: '/api/users/:uuid', queryParameters: ['token'] })
    expect(JSON.stringify(endpoints)).not.toContain('secret')
    const dependencies = await Bun.file(store.path(summary.dependencies.path)).json()
    expect(dependencies.leads[0]).toMatchObject({ package: '@scope/library', basis: 'source-map-path' })
    const routes = await Bun.file(store.path(summary.sourceRoutes.path)).json()
    expect(routes.leads[0]).toMatchObject({ route: '/api/users/123', queryParameters: ['token'] })
    expect(JSON.stringify(routes)).not.toContain('secret')
    const trace = await Bun.file(store.path(summary.trace.path)).json()
    expect(trace).toMatchObject({ eventCount: 2, userTimingOverflow: 0, longTaskOverflow: 0 })
    expect(trace.longTasks).toHaveLength(1)
  })
})
