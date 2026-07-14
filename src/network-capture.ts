import type { ArtifactStore } from './artifact-store'
import { extensionFor } from './artifact-store'
import type { CdpClient } from './cdp'
import { sendRaw } from './cdp'

interface RequestRecord {
  sessionId: string
  requestId: string
  url: string
  method: string
  request?: unknown
  response?: Record<string, unknown>
  redirects: Array<{ url: string; status: number; response: unknown }>
  extra: unknown[]
}

export class RequestLedger {
  private readonly records = new Map<string, RequestRecord>()
  private key(sessionId: string, requestId: string): string { return `${sessionId}:${requestId}` }

  request(sessionId: string, params: any): RequestRecord {
    const key = this.key(sessionId, params.requestId)
    const existing = this.records.get(key)
    const redirects = existing?.redirects ?? []
    if (params.redirectResponse) {
      redirects.push({
        url: String(params.redirectResponse.url ?? existing?.url ?? ''),
        status: Number(params.redirectResponse.status ?? 0),
        response: params.redirectResponse,
      })
    }
    const record: RequestRecord = {
      sessionId,
      requestId: params.requestId,
      url: String(params.request.url),
      method: String(params.request.method),
      request: params,
      redirects,
      extra: existing?.extra ?? [],
    }
    this.records.set(key, record)
    return record
  }

  response(sessionId: string, params: any): RequestRecord | undefined {
    const record = this.records.get(this.key(sessionId, params.requestId))
    if (record) record.response = params.response
    return record
  }

  addExtra(sessionId: string, requestId: string, value: unknown): void {
    this.records.get(this.key(sessionId, requestId))?.extra.push(value)
  }

  snapshot(sessionId: string, requestId: string): RequestRecord | undefined {
    return this.records.get(this.key(sessionId, requestId))
  }
}

export class NetworkCapture {
  readonly ledger = new RequestLedger()
  private readonly pending = new Set<Promise<void>>()

  constructor(private readonly client: CdpClient, private readonly store: ArtifactStore) {}

  handle(method: string, params: any, sessionId = 'browser'): void {
    if (method === 'Network.requestWillBeSent') {
      this.ledger.request(sessionId, params)
      this.store.counts.requests += 1
      void this.store.appendJsonl('network/requests.jsonl', { at: new Date().toISOString(), sessionId, ...params })
    } else if (method === 'Network.responseReceived') {
      this.ledger.response(sessionId, params)
      void this.store.appendJsonl('network/responses.jsonl', { at: new Date().toISOString(), sessionId, ...params })
    } else if (method === 'Network.requestWillBeSentExtraInfo' || method === 'Network.responseReceivedExtraInfo') {
      this.ledger.addExtra(sessionId, params.requestId, { method, ...params })
      void this.store.appendJsonl('network/extra-info.jsonl', { at: new Date().toISOString(), sessionId, method, ...params })
    } else if (method === 'Network.loadingFinished') {
      this.track(this.captureBody(sessionId, params.requestId))
    } else if (method === 'Network.loadingFailed') {
      void this.store.appendJsonl('network/failures.jsonl', { at: new Date().toISOString(), sessionId, ...params })
    } else if (method.startsWith('Network.webSocket')) {
      if (method.endsWith('FrameReceived') || method.endsWith('FrameSent')) this.store.counts.websocketFrames += 1
      void this.store.appendJsonl('network/websockets.jsonl', { at: new Date().toISOString(), sessionId, method, ...params })
    } else if (method === 'Network.eventSourceMessageReceived') {
      void this.store.appendJsonl('network/event-source.jsonl', { at: new Date().toISOString(), sessionId, ...params })
    }
  }

  private track(promise: Promise<void>): void {
    this.pending.add(promise)
    void promise.finally(() => this.pending.delete(promise))
  }

  private async captureBody(sessionId: string, requestId: string): Promise<void> {
    const record = this.ledger.snapshot(sessionId, requestId)
    try {
      const body = await sendRaw<{ body: string; base64Encoded: boolean }>(
        this.client,
        'Network.getResponseBody',
        { requestId },
        sessionId === 'browser' ? undefined : sessionId,
      )
      const buffer = body.base64Encoded ? Buffer.from(body.body, 'base64') : Buffer.from(body.body)
      const mimeType = String(record?.response?.mimeType ?? '')
      const path = await this.store.writeContent('network/bodies', buffer, extensionFor(record?.url ?? '', mimeType))
      this.store.counts.bodies += 1
      await this.store.appendJsonl('network/body-map.jsonl', {
        sessionId, requestId, url: record?.url, mimeType, base64Encoded: body.base64Encoded,
        bytes: buffer.byteLength, path,
      })
    } catch (error) {
      await this.store.warn('Network.getResponseBody', error, { sessionId, requestId, url: record?.url })
    }
  }

  async drain(): Promise<void> {
    await Promise.all([...this.pending])
  }
}
