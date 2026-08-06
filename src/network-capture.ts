import type { ArtifactStore, ContentWriter } from './artifact-store'
import { extensionFor } from './artifact-store'
import type { CdpClient } from './cdp'
import { sendRaw } from './cdp'

export type ResponseBodyState =
  | { status: 'pending' }
  | { status: 'complete'; source: 'stream' | 'getResponseBody'; path: string; bytes: number }
  | { status: 'bodyless'; reason: string }
  | { status: 'partial'; source: 'stream'; path?: string; bytes: number; reason: string }
  | { status: 'unavailable'; reason: string; error?: string }

export type RequestBodyState =
  | { status: 'none' }
  | { status: 'pending' }
  | { status: 'complete'; source: 'request-event' | 'getRequestPostData'; path: string; bytes: number }
  | { status: 'partial'; source: 'request-event' | 'getRequestPostData'; path: string; bytes: number; reason: string }
  | { status: 'unavailable'; reason: string; error?: string }

export interface RequestSummary {
  hopId: string
  chainId: string
  hopIndex: number
  sessionId: string
  requestId: string
  url: string
  method: string
  documentUrl?: string
  resourceType?: string
  frameId?: string
  loaderId?: string
  timestamp?: number
  wallTime?: number
  initiator?: unknown
  status?: number
  statusText?: string
  mimeType?: string
  protocol?: string
  remoteIPAddress?: string
  fromDiskCache?: boolean
  fromServiceWorker?: boolean
  completion: 'open' | 'finished' | 'failed' | 'redirected' | 'cutoff'
  requestBody: RequestBodyState
  body: ResponseBodyState
}

interface RequestRecord extends RequestSummary {
  requestHeaders: Record<string, string>
  responseHeaders?: Record<string, string>
  requestExtra?: unknown
  responseExtra?: unknown
  errorText?: string
  reportedDecodedBodyBytes: number
}

interface StreamState {
  record: RequestRecord
  writer?: ContentWriter
  queued: Buffer[]
  armed: boolean
  closed: boolean
  truncated: boolean
  arm: Promise<boolean>
}

const MAX_STREAMED_BODY_BYTES = 100_000_000

function physicalKey(sessionId: string, requestId: string): string {
  return `${sessionId}:${requestId}`
}

function bodylessReason(method: string, status: number): string | undefined {
  if (method === 'HEAD') return 'HEAD'
  if (status >= 100 && status < 200) return 'status-1xx'
  if ([204, 205, 304].includes(status)) return `status-${status}`
  return undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sanitizeRequest(request: any): Record<string, unknown> {
  if (!request || typeof request !== 'object') return request
  const { postData: _postData, postDataEntries: _postDataEntries, ...safe } = request
  return {
    ...safe,
    ...(_postData !== undefined || _postDataEntries !== undefined ? { postDataStoredSeparately: true } : {}),
  }
}

export function networkEventForJournal(method: string, params: any): unknown {
  if (method === 'Network.dataReceived' && params?.data !== undefined) {
    const { data, ...metadata } = params
    return { ...metadata, dataOmitted: true, decodedChunkBytes: Buffer.from(String(data), 'base64').byteLength }
  }
  if (method === 'Network.requestWillBeSent' && params?.request) {
    return { ...params, request: sanitizeRequest(params.request) }
  }
  return params
}

export class RequestLedger {
  private readonly records: RequestRecord[] = []
  private readonly active = new Map<string, RequestRecord>()
  private readonly requestExtraQueue = new Map<string, unknown[]>()
  private readonly responseExtraQueue = new Map<string, unknown[]>()

  request(sessionId: string, params: any): { record: RequestRecord; redirected?: RequestRecord } {
    const key = physicalKey(sessionId, String(params.requestId))
    const previous = this.active.get(key)
    let redirected: RequestRecord | undefined
    if (previous && params.redirectResponse) {
      redirected = previous
      this.applyResponse(previous, params.redirectResponse)
      previous.completion = 'redirected'
      previous.body = { status: 'unavailable', reason: 'redirect-body-not-exposed-by-cdp' }
    }

    const hopIndex = previous ? previous.hopIndex + 1 : 0
    const chainId = key
    const request = params.request ?? {}
    const record: RequestRecord = {
      hopId: `${chainId}:${hopIndex}`,
      chainId,
      hopIndex,
      sessionId,
      requestId: String(params.requestId),
      url: String(request.url ?? ''),
      method: String(request.method ?? 'GET'),
      ...(params.documentURL ? { documentUrl: String(params.documentURL) } : {}),
      ...(params.type ? { resourceType: String(params.type) } : {}),
      ...(params.frameId ? { frameId: String(params.frameId) } : {}),
      ...(params.loaderId ? { loaderId: String(params.loaderId) } : {}),
      ...(typeof params.timestamp === 'number' ? { timestamp: params.timestamp } : {}),
      ...(typeof params.wallTime === 'number' ? { wallTime: params.wallTime } : {}),
      ...(params.initiator ? { initiator: params.initiator } : {}),
      completion: 'open',
      requestBody: request.hasPostData || request.postData !== undefined || request.postDataEntries
        ? { status: 'pending' }
        : { status: 'none' },
      body: { status: 'pending' },
      requestHeaders: request.headers ?? {},
      reportedDecodedBodyBytes: 0,
    }
    this.records.push(record)
    this.active.set(key, record)
    this.pairExtra(key)
    return { record, ...(redirected ? { redirected } : {}) }
  }

  response(sessionId: string, params: any): RequestRecord | undefined {
    const record = this.active.get(physicalKey(sessionId, String(params.requestId)))
    if (record) this.applyResponse(record, params.response ?? {})
    return record
  }

  private applyResponse(record: RequestRecord, response: any): void {
    record.status = Number(response.status ?? 0)
    record.statusText = String(response.statusText ?? '')
    record.mimeType = String(response.mimeType ?? '')
    record.protocol = String(response.protocol ?? '')
    if (response.remoteIPAddress) record.remoteIPAddress = String(response.remoteIPAddress)
    record.fromDiskCache = Boolean(response.fromDiskCache)
    record.fromServiceWorker = Boolean(response.fromServiceWorker)
    record.responseHeaders = response.headers ?? {}
  }

  addExtra(sessionId: string, requestId: string, kind: 'request' | 'response', value: unknown): void {
    const key = physicalKey(sessionId, requestId)
    const queueMap = kind === 'request' ? this.requestExtraQueue : this.responseExtraQueue
    const queue = queueMap.get(key) ?? []
    queue.push(value)
    queueMap.set(key, queue)
    this.pairExtra(key)
  }

  private pairExtra(key: string): void {
    const records = this.records.filter((record) => record.chainId === key)
    const requestQueue = this.requestExtraQueue.get(key) ?? []
    for (const record of records) {
      if (record.requestExtra === undefined && requestQueue.length > 0) record.requestExtra = requestQueue.shift()
    }
    const responseQueue = this.responseExtraQueue.get(key) ?? []
    for (const record of records) {
      if (record.responseExtra === undefined && responseQueue.length > 0) record.responseExtra = responseQueue.shift()
    }
  }

  activeRecord(sessionId: string, requestId: string): RequestRecord | undefined {
    return this.active.get(physicalKey(sessionId, requestId))
  }

  allRecords(): RequestRecord[] { return this.records }

  summaries(): RequestSummary[] {
    return this.records.map(({ requestHeaders: _requestHeaders, responseHeaders: _responseHeaders, requestExtra: _requestExtra, responseExtra: _responseExtra, errorText: _errorText, reportedDecodedBodyBytes: _reportedDecodedBodyBytes, ...record }) => record)
  }
}

export class NetworkCapture {
  readonly ledger = new RequestLedger()
  private readonly pending = new Set<Promise<void>>()
  private readonly streams = new Map<string, StreamState>()

  constructor(private readonly client: CdpClient, private readonly store: ArtifactStore) {}

  handle(method: string, params: any, sessionId = 'browser'): void {
    if (method === 'Network.requestWillBeSent') {
      const { record, redirected } = this.ledger.request(sessionId, params)
      this.store.counts.requests += 1
      if (redirected) this.track(this.closeRedirectStream(redirected))
      this.track(this.captureRequestBody(record, params.request))
      void this.store.appendJsonl('network/requests.jsonl', {
        at: new Date().toISOString(), sessionId, hopId: record.hopId, ...params,
        request: sanitizeRequest(params.request),
      })
    } else if (method === 'Network.responseReceived') {
      const record = this.ledger.response(sessionId, params)
      void this.store.appendJsonl('network/responses.jsonl', {
        at: new Date().toISOString(), sessionId, hopId: record?.hopId, ...params,
      })
      if (record) {
        const reason = bodylessReason(record.method, record.status ?? 0)
        if (reason) record.body = { status: 'bodyless', reason }
        else this.armStream(record)
      }
    } else if (method === 'Network.requestWillBeSentExtraInfo' || method === 'Network.responseReceivedExtraInfo') {
      const kind = method === 'Network.requestWillBeSentExtraInfo' ? 'request' : 'response'
      this.ledger.addExtra(sessionId, String(params.requestId), kind, { method, ...params })
      void this.store.appendJsonl('network/extra-info.jsonl', { at: new Date().toISOString(), sessionId, method, ...params })
    } else if (method === 'Network.dataReceived') {
      const record = this.ledger.activeRecord(sessionId, String(params.requestId))
      if (record) {
        if (typeof params.dataLength === 'number') record.reportedDecodedBodyBytes += params.dataLength
        if (params.data !== undefined) this.track(this.appendStreamChunk(record, Buffer.from(String(params.data), 'base64')))
      }
    } else if (method === 'Network.loadingFinished') {
      const record = this.ledger.activeRecord(sessionId, String(params.requestId))
      if (record) {
        record.completion = 'finished'
        this.track(this.completeBody(record))
      }
    } else if (method === 'Network.loadingFailed') {
      const record = this.ledger.activeRecord(sessionId, String(params.requestId))
      if (record) {
        record.completion = 'failed'
        record.errorText = params.errorText
        this.track(this.failBody(record, String(params.errorText ?? 'loading failed')))
      }
      void this.store.appendJsonl('network/failures.jsonl', { at: new Date().toISOString(), sessionId, hopId: record?.hopId, ...params })
    } else if (method.startsWith('Network.webSocket')) {
      if (method.endsWith('FrameReceived') || method.endsWith('FrameSent')) this.store.counts.websocketFrames += 1
      void this.store.appendJsonl('network/websockets.jsonl', { at: new Date().toISOString(), sessionId, method, ...params })
    } else if (method === 'Network.eventSourceMessageReceived') {
      void this.store.appendJsonl('network/event-source.jsonl', { at: new Date().toISOString(), sessionId, ...params })
    }
  }

  private track(promise: Promise<void>): void {
    const tracked = promise.catch((error) => this.store.warn('network-capture', error))
    this.pending.add(tracked)
    void tracked.then(
      () => this.pending.delete(tracked),
      () => this.pending.delete(tracked),
    )
  }

  private async captureRequestBody(record: RequestRecord, request: any): Promise<void> {
    if (record.requestBody.status !== 'pending') return
    try {
      let buffer: Buffer
      let source: 'request-event' | 'getRequestPostData'
      if (typeof request.postData === 'string') {
        buffer = Buffer.from(request.postData)
        source = 'request-event'
      } else {
        const result = await sendRaw<{ postData: string; base64Encoded?: boolean }>(
          this.client,
          'Network.getRequestPostData',
          { requestId: record.requestId },
          record.sessionId === 'browser' ? undefined : record.sessionId,
        )
        buffer = result.base64Encoded ? Buffer.from(result.postData, 'base64') : Buffer.from(result.postData)
        source = 'getRequestPostData'
      }
      const contentType = Object.entries(record.requestHeaders).find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? ''
      const path = await this.store.writeContent('network/request-bodies', buffer, extensionFor(record.url, contentType))
      record.requestBody = contentType.toLowerCase().includes('multipart/form-data')
        ? { status: 'partial', source, path, bytes: buffer.byteLength, reason: 'multipart file bytes are not exposed by Network.getRequestPostData' }
        : { status: 'complete', source, path, bytes: buffer.byteLength }
    } catch (error) {
      record.requestBody = { status: 'unavailable', reason: 'request-body-not-exposed', error: errorMessage(error) }
      await this.store.warn('Network.getRequestPostData', error, { hopId: record.hopId, url: record.url })
    }
  }

  private armStream(record: RequestRecord): void {
    if (this.streams.has(record.hopId) || record.body.status !== 'pending') return
    const state: StreamState = {
      record,
      queued: [],
      armed: false,
      closed: false,
      truncated: false,
      arm: Promise.resolve(false),
    }
    state.arm = this.startStream(state)
    this.streams.set(record.hopId, state)
  }

  private async startStream(state: StreamState): Promise<boolean> {
    try {
      state.writer = await this.store.createContentWriter(
        'network/bodies',
        extensionFor(state.record.url, state.record.mimeType ?? ''),
      )
      const { bufferedData } = await sendRaw<{ bufferedData: string }>(
        this.client,
        'Network.streamResourceContent',
        { requestId: state.record.requestId },
        state.record.sessionId === 'browser' ? undefined : state.record.sessionId,
      )
      if (bufferedData) await this.appendToWriter(state, Buffer.from(bufferedData, 'base64'))
      while (state.queued.length > 0) await this.appendToWriter(state, state.queued.shift()!)
      state.armed = true
      return true
    } catch {
      await state.writer?.discard()
      delete state.writer
      state.queued.length = 0
      return false
    }
  }

  private async appendStreamChunk(record: RequestRecord, chunk: Buffer): Promise<void> {
    const state = this.streams.get(record.hopId)
    if (!state || state.closed) return
    if (!state.armed) {
      state.queued.push(chunk)
      return
    }
    await this.appendToWriter(state, chunk)
  }

  private async appendToWriter(state: StreamState, chunk: Buffer): Promise<void> {
    if (!state.writer || state.closed || state.truncated) return
    const remaining = MAX_STREAMED_BODY_BYTES - state.writer.bytes
    if (remaining <= 0) {
      state.truncated = true
      return
    }
    if (chunk.byteLength > remaining) {
      await state.writer.append(chunk.subarray(0, remaining))
      state.truncated = true
      return
    }
    await state.writer.append(chunk)
  }

  private async completeBody(record: RequestRecord): Promise<void> {
    if (record.body.status !== 'pending') return
    const state = this.streams.get(record.hopId)
    if (state && await state.arm && state.writer) {
      await this.finishStream(record, state)
      return
    }
    await this.captureBodyFallback(record)
  }

  private async captureBodyFallback(record: RequestRecord): Promise<void> {
    try {
      const body = await sendRaw<{ body: string; base64Encoded: boolean }>(
        this.client,
        'Network.getResponseBody',
        { requestId: record.requestId },
        record.sessionId === 'browser' ? undefined : record.sessionId,
      )
      const buffer = body.base64Encoded ? Buffer.from(body.body, 'base64') : Buffer.from(body.body)
      const path = await this.store.writeContent('network/bodies', buffer, extensionFor(record.url, record.mimeType ?? ''))
      record.body = { status: 'complete', source: 'getResponseBody', path, bytes: buffer.byteLength }
      this.store.counts.bodies += 1
    } catch (error) {
      record.body = {
        status: 'unavailable',
        reason: record.resourceType === 'Preflight' ? 'preflight-body-not-exposed-by-cdp' : 'response-body-not-retained-by-cdp',
        error: errorMessage(error),
      }
      await this.store.warn('Network.getResponseBody', error, { hopId: record.hopId, url: record.url })
    }
  }

  private async failBody(record: RequestRecord, reason: string): Promise<void> {
    if (record.body.status !== 'pending') return
    const state = this.streams.get(record.hopId)
    if (state && await state.arm && state.writer) {
      await this.finishStream(record, state, reason)
    } else {
      record.body = { status: 'unavailable', reason }
    }
  }

  private async closeRedirectStream(record: RequestRecord): Promise<void> {
    const state = this.streams.get(record.hopId)
    if (!state) return
    if (await state.arm && state.writer && !state.closed) {
      await this.finishStream(record, state)
    }
  }

  private async finishStream(record: RequestRecord, state: StreamState, failureReason?: string): Promise<void> {
    state.closed = true
    try {
      const result = await state.writer!.finish()
      const byteMismatch = record.reportedDecodedBodyBytes > 0 && result.bytes !== record.reportedDecodedBodyBytes
      const reason = failureReason
        ?? (state.truncated ? `capture limit ${MAX_STREAMED_BODY_BYTES} bytes` : undefined)
        ?? (byteMismatch ? `CDP reported ${record.reportedDecodedBodyBytes} decoded bytes; persisted ${result.bytes}` : undefined)
      record.body = reason
        ? { status: 'partial', source: 'stream', ...result, reason }
        : { status: 'complete', source: 'stream', ...result }
      if (record.body.status === 'complete') this.store.counts.bodies += 1
    } catch (error) {
      await state.writer?.discard()
      record.body = { status: 'unavailable', reason: 'storage-write-failed', error: errorMessage(error) }
      await this.store.warn('response-body-storage', error, { hopId: record.hopId, url: record.url })
    }
  }

  async finishOpen(): Promise<void> {
    for (const record of this.ledger.allRecords()) {
      if (record.completion !== 'open') continue
      record.completion = 'cutoff'
      if (record.body.status === 'pending') await this.failBody(record, 'capture-ended-before-response-completed')
      if (record.requestBody.status === 'pending') record.requestBody = { status: 'unavailable', reason: 'capture-ended-before-request-body-completed' }
    }
  }

  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending])
  }

  async writeExchanges(): Promise<void> {
    const records = this.ledger.allRecords()
    const rows = records.map(({ requestExtra: _requestExtra, responseExtra: _responseExtra, reportedDecodedBodyBytes: _reportedDecodedBodyBytes, ...record }) => JSON.stringify(record)).join('\n')
    await this.store.write('network/exchanges.jsonl', rows ? `${rows}\n` : '')
    const bodyRows = records.map((record) => JSON.stringify({
      hopId: record.hopId,
      sessionId: record.sessionId,
      requestId: record.requestId,
      url: record.url,
      mimeType: record.mimeType,
      body: record.body,
    })).join('\n')
    await this.store.write('network/body-map.jsonl', bodyRows ? `${bodyRows}\n` : '')
    const requestBodyRows = records.map((record) => JSON.stringify({
      hopId: record.hopId,
      sessionId: record.sessionId,
      requestId: record.requestId,
      url: record.url,
      requestBody: record.requestBody,
    })).join('\n')
    await this.store.write('network/request-body-map.jsonl', requestBodyRows ? `${requestBodyRows}\n` : '')
  }

  summaries(): RequestSummary[] { return this.ledger.summaries() }
}
