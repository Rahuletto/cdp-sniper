import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArtifactStore } from '../src/artifact-store'
import type { CdpClient } from '../src/cdp'
import { NetworkCapture, RequestLedger, networkEventForJournal } from '../src/network-capture'

const temporaryPaths: string[] = []

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function temporaryStore(): Promise<ArtifactStore> {
  const path = await mkdtemp(join(tmpdir(), 'cdp-network-test-'))
  temporaryPaths.push(path)
  return ArtifactStore.create(path, 'https://example.com/')
}

function request(requestId: string, url: string, extra: Record<string, unknown> = {}): any {
  return {
    requestId,
    request: { url, method: 'GET', headers: {}, ...extra },
    type: 'Fetch',
    timestamp: 1,
    wallTime: 1_700_000_000,
  }
}

describe('network capture', () => {
  test('creates immutable logical hops when CDP reuses an id for redirects', () => {
    const ledger = new RequestLedger()
    ledger.request('session', request('1', 'https://example.com/first'))
    ledger.request('session', {
      ...request('1', 'https://example.com/final'),
      redirectResponse: { url: 'https://example.com/first', status: 302, statusText: 'Found', headers: {} },
    })
    ledger.response('session', {
      requestId: '1',
      response: { status: 200, statusText: 'OK', mimeType: 'text/plain', headers: {} },
    })

    expect(ledger.summaries()).toMatchObject([
      {
        hopId: 'session:1:0',
        hopIndex: 0,
        url: 'https://example.com/first',
        status: 302,
        completion: 'redirected',
        body: { status: 'unavailable', reason: 'redirect-body-not-exposed-by-cdp' },
      },
      {
        hopId: 'session:1:1',
        hopIndex: 1,
        url: 'https://example.com/final',
        status: 200,
        completion: 'open',
      },
    ])
  })

  test('streams buffered and live response bytes exactly once', async () => {
    const store = await temporaryStore()
    let releaseStream!: (value: { bufferedData: string }) => void
    const streamResult = new Promise<{ bufferedData: string }>((resolve) => { releaseStream = resolve })
    const client = {
      send: async (method: string) => {
        if (method === 'Network.streamResourceContent') return streamResult
        throw new Error(`Unexpected CDP command: ${method}`)
      },
    } as unknown as CdpClient
    const capture = new NetworkCapture(client, store)
    capture.handle('Network.requestWillBeSent', request('1', 'https://example.com/data'), 'session')
    capture.handle('Network.responseReceived', {
      requestId: '1',
      response: { status: 200, statusText: 'OK', mimeType: 'text/plain', headers: {} },
    }, 'session')
    await Bun.sleep(5)
    capture.handle('Network.dataReceived', {
      requestId: '1',
      dataLength: 6,
      encodedDataLength: 6,
    }, 'session')
    capture.handle('Network.dataReceived', {
      requestId: '1',
      data: Buffer.from('world').toString('base64'),
      dataLength: 5,
      encodedDataLength: 5,
    }, 'session')
    releaseStream({ bufferedData: Buffer.from('hello ').toString('base64') })
    capture.handle('Network.loadingFinished', { requestId: '1' }, 'session')
    await capture.drain()

    const [summary] = capture.summaries()
    expect(summary?.body).toMatchObject({ status: 'complete', source: 'stream', bytes: 11 })
    if (summary?.body.status !== 'complete') throw new Error('Expected a complete body')
    expect(await readFile(store.path(summary.body.path), 'utf8')).toBe('hello world')
  })

  test('falls back to getResponseBody when passive streaming is unsupported', async () => {
    const store = await temporaryStore()
    const calls: string[] = []
    const client = {
      send: async (method: string) => {
        calls.push(method)
        if (method === 'Network.streamResourceContent') throw new Error('Method not found')
        if (method === 'Network.getResponseBody') return { body: '{"ok":true}', base64Encoded: false }
        throw new Error(`Unexpected CDP command: ${method}`)
      },
    } as unknown as CdpClient
    const capture = new NetworkCapture(client, store)
    capture.handle('Network.requestWillBeSent', request('1', 'https://example.com/data.json'), 'session')
    capture.handle('Network.responseReceived', {
      requestId: '1',
      response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: {} },
    }, 'session')
    capture.handle('Network.loadingFinished', { requestId: '1' }, 'session')
    await capture.drain()

    expect(capture.summaries()[0]?.body).toMatchObject({ status: 'complete', source: 'getResponseBody' })
    expect(calls).toEqual(['Network.streamResourceContent', 'Network.getResponseBody'])
  })

  test('marks a streamed body partial when CDP byte accounting does not match', async () => {
    const store = await temporaryStore()
    const client = {
      send: async (method: string) => {
        if (method === 'Network.streamResourceContent') return { bufferedData: Buffer.from('short').toString('base64') }
        throw new Error(`Unexpected CDP command: ${method}`)
      },
    } as unknown as CdpClient
    const capture = new NetworkCapture(client, store)
    capture.handle('Network.requestWillBeSent', request('1', 'https://example.com/data'), 'session')
    capture.handle('Network.responseReceived', {
      requestId: '1', response: { status: 200, mimeType: 'text/plain', headers: {} },
    }, 'session')
    capture.handle('Network.dataReceived', { requestId: '1', dataLength: 7 }, 'session')
    capture.handle('Network.loadingFinished', { requestId: '1' }, 'session')
    await capture.drain()

    expect(capture.summaries()[0]?.body).toMatchObject({
      status: 'partial', bytes: 5, reason: 'CDP reported 7 decoded bytes; persisted 5',
    })
  })

  test('preserves binary request bytes returned as base64', async () => {
    const store = await temporaryStore()
    const bytes = Buffer.from([0xff, 0x00, 0x80, 0x41])
    const client = {
      send: async (method: string) => {
        if (method === 'Network.getRequestPostData') return { postData: bytes.toString('base64'), base64Encoded: true }
        throw new Error(`Unexpected CDP command: ${method}`)
      },
    } as unknown as CdpClient
    const capture = new NetworkCapture(client, store)
    capture.handle('Network.requestWillBeSent', request('1', 'https://example.com/upload', {
      method: 'POST', hasPostData: true, headers: { 'Content-Type': 'application/octet-stream' },
    }), 'session')
    await capture.drain()

    const body = capture.summaries()[0]?.requestBody
    expect(body).toMatchObject({ status: 'complete', bytes: 4 })
    if (body?.status !== 'complete') throw new Error('Expected complete request body')
    expect(await readFile(store.path(body.path))).toEqual(bytes)
  })

  test('classifies protocol-bodyless responses without requesting content', async () => {
    const store = await temporaryStore()
    const calls: string[] = []
    const client = { send: async (method: string) => { calls.push(method); return {} } } as unknown as CdpClient
    const capture = new NetworkCapture(client, store)
    capture.handle('Network.requestWillBeSent', request('1', 'https://example.com/no-content'), 'session')
    capture.handle('Network.responseReceived', {
      requestId: '1',
      response: { status: 204, statusText: 'No Content', mimeType: '', headers: {} },
    }, 'session')
    capture.handle('Network.loadingFinished', { requestId: '1' }, 'session')
    await capture.drain()
    await capture.writeExchanges()

    expect(capture.summaries()[0]?.body).toEqual({ status: 'bodyless', reason: 'status-204' })
    expect(calls).toEqual([])
    const bodyMap = JSON.parse((await readFile(store.path('network/body-map.jsonl'), 'utf8')).trim())
    expect(bodyMap.body).toEqual({ status: 'bodyless', reason: 'status-204' })
  })

  test('does not let ambiguous ExtraInfo headers cross redirect hops', async () => {
    const store = await temporaryStore()
    const capture = new NetworkCapture({ send: async () => ({}) } as unknown as CdpClient, store)
    capture.handle('Network.requestWillBeSent', request('1', 'https://example.com/first', {
      headers: { Authorization: 'first-hop' },
    }), 'session')
    capture.handle('Network.requestWillBeSent', {
      ...request('1', 'https://example.com/final', { headers: { Authorization: 'final-hop' } }),
      redirectResponse: { status: 302, statusText: 'Found', headers: {} },
    }, 'session')
    capture.handle('Network.requestWillBeSentExtraInfo', {
      requestId: '1', headers: { Authorization: 'ambiguous-extra-info' },
    }, 'session')
    await capture.drain()
    await capture.writeExchanges()

    const exchanges = (await readFile(store.path('network/exchanges.jsonl'), 'utf8'))
      .trim().split('\n').map((row) => JSON.parse(row))
    expect(exchanges.map((exchange) => exchange.requestHeaders.Authorization)).toEqual(['first-hop', 'final-hop'])
    expect(JSON.stringify(exchanges)).not.toContain('ambiguous-extra-info')
  })

  test('omits streamed bytes and request payloads from the raw event journal', () => {
    expect(networkEventForJournal('Network.dataReceived', {
      requestId: '1', data: Buffer.from('secret').toString('base64'), dataLength: 6,
    })).toEqual({ requestId: '1', dataLength: 6, dataOmitted: true, decodedChunkBytes: 6 })
    expect(networkEventForJournal('Network.requestWillBeSent', request('1', 'https://example.com', {
      method: 'POST', postData: 'secret', hasPostData: true,
    }))).toMatchObject({ request: { method: 'POST', hasPostData: true, postDataStoredSeparately: true } })
  })
})
