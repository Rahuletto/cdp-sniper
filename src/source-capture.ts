import { createHash } from 'node:crypto'
import type { ArtifactStore } from './artifact-store'
import type { CdpClient } from './cdp'
import { sendRaw } from './cdp'

const MAX_SOURCE_MAP_BYTES = 50_000_000

export interface SourceSummary {
  sessionId?: string
  scriptId: string
  url: string
  path: string
  bytes: number
  sourceMapUrl?: string
  sourceMapPath?: string
}

export class SourceCapture {
  private readonly pending = new Set<Promise<void>>()
  private readonly captured: SourceSummary[] = []
  constructor(
    private readonly client: CdpClient,
    private readonly store: ArtifactStore,
    private readonly fetchRemoteSourceMaps = false,
  ) {}

  handle(method: string, params: any, sessionId?: string): void {
    if (method === 'Debugger.scriptParsed') this.track(this.script(params, sessionId))
    if (method === 'CSS.styleSheetAdded') this.track(this.stylesheet(params, sessionId))
  }

  private track(promise: Promise<void>): void {
    this.pending.add(promise)
    void promise.then(
      () => this.pending.delete(promise),
      () => this.pending.delete(promise),
    )
  }

  private async script(params: any, sessionId?: string): Promise<void> {
    try {
      const { scriptSource } = await sendRaw<{ scriptSource: string }>(this.client, 'Debugger.getScriptSource', { scriptId: params.scriptId }, sessionId)
      const hash = createHash('sha256').update(scriptSource).digest('hex')
      const path = await this.store.write(`sources/scripts/${hash}.js`, scriptSource)
      const sourceMapReference = params.sourceMapURL ? String(params.sourceMapURL) : undefined
      const source: SourceSummary = {
        ...(sessionId ? { sessionId } : {}),
        scriptId: String(params.scriptId),
        url: String(params.url ?? ''),
        path,
        bytes: Buffer.byteLength(scriptSource),
        ...(sourceMapReference ? { sourceMapUrl: sourceMapReference.startsWith('data:') ? 'inline' : sourceMapReference } : {}),
      }
      this.store.counts.scripts += 1
      await this.store.appendJsonl('sources/scripts.jsonl', { sessionId, path, ...params })
      if (sourceMapReference && (sourceMapReference.startsWith('data:') || this.fetchRemoteSourceMaps)) {
        const sourceMapPath = await this.captureSourceMap(source, sourceMapReference).catch(async (error) => {
          await this.store.warn('source-map', error, { sessionId, scriptId: source.scriptId, url: source.sourceMapUrl })
          return undefined
        })
        if (sourceMapPath) source.sourceMapPath = sourceMapPath
      }
      this.captured.push(source)
    } catch (error) { await this.store.warn('Debugger.getScriptSource', error, { sessionId, scriptId: params.scriptId, url: params.url }) }
  }

  private async captureSourceMap(source: SourceSummary, reference: string): Promise<string> {
    if (reference.startsWith('data:')) {
      const match = /^data:([^,]*?),(.*)$/s.exec(reference)
      if (!match) throw new Error('Invalid source-map data URL')
      const body = match[1]?.includes(';base64')
        ? Buffer.from(match[2]!, 'base64')
        : Buffer.from(decodeURIComponent(match[2]!))
      if (body.byteLength > MAX_SOURCE_MAP_BYTES) throw new Error(`Source map exceeds ${MAX_SOURCE_MAP_BYTES} byte limit`)
      return this.store.writeContent('sources/maps', body, '.map')
    }
    if (!source.url) throw new Error('Cannot resolve source map for a script without a URL')
    const url = new URL(reference, source.url).href
    const { resource } = await sendRaw<{
      resource: { success: boolean; httpStatusCode?: number; netErrorName?: string; stream?: string }
    }>(this.client, 'Network.loadNetworkResource', {
      url,
      options: { disableCache: false, includeCredentials: true },
    }, source.sessionId)
    if (!resource.success || !resource.stream) {
      throw new Error(`Source-map download failed (${resource.httpStatusCode ?? resource.netErrorName ?? 'no stream'})`)
    }
    const writer = await this.store.createContentWriter('sources/maps', '.map')
    try {
      for (;;) {
        const part = await sendRaw<{ data: string; base64Encoded?: boolean; eof: boolean }>(
          this.client,
          'IO.read',
          { handle: resource.stream },
        )
        const chunk = Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8')
        if (writer.bytes + chunk.byteLength > MAX_SOURCE_MAP_BYTES) throw new Error(`Source map exceeds ${MAX_SOURCE_MAP_BYTES} byte limit`)
        await writer.append(chunk)
        if (part.eof) break
      }
      return (await writer.finish()).path
    } catch (error) {
      await writer.discard()
      throw error
    } finally {
      await sendRaw(this.client, 'IO.close', { handle: resource.stream }).catch(() => undefined)
    }
  }

  private async stylesheet(params: any, sessionId?: string): Promise<void> {
    try {
      const { text } = await sendRaw<{ text: string }>(this.client, 'CSS.getStyleSheetText', { styleSheetId: params.header.styleSheetId }, sessionId)
      const hash = createHash('sha256').update(text).digest('hex')
      const path = await this.store.write(`sources/styles/${hash}.css`, text)
      this.store.counts.stylesheets += 1
      await this.store.appendJsonl('sources/stylesheets.jsonl', { sessionId, path, header: params.header })
    } catch (error) { await this.store.warn('CSS.getStyleSheetText', error, { sessionId, header: params.header }) }
  }

  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending])
  }

  summaries(): SourceSummary[] { return [...this.captured] }
}
