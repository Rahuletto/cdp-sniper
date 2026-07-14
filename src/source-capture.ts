import { createHash } from 'node:crypto'
import type { ArtifactStore } from './artifact-store'
import type { CdpClient } from './cdp'
import { sendRaw } from './cdp'

export class SourceCapture {
  private readonly pending = new Set<Promise<void>>()
  constructor(private readonly client: CdpClient, private readonly store: ArtifactStore) {}

  handle(method: string, params: any, sessionId?: string): void {
    if (method === 'Debugger.scriptParsed') this.track(this.script(params, sessionId))
    if (method === 'CSS.styleSheetAdded') this.track(this.stylesheet(params, sessionId))
  }

  private track(promise: Promise<void>): void {
    this.pending.add(promise)
    void promise.finally(() => this.pending.delete(promise))
  }

  private async script(params: any, sessionId?: string): Promise<void> {
    try {
      const { scriptSource } = await sendRaw<{ scriptSource: string }>(this.client, 'Debugger.getScriptSource', { scriptId: params.scriptId }, sessionId)
      const hash = createHash('sha256').update(scriptSource).digest('hex')
      const path = await this.store.write(`sources/scripts/${hash}.js`, scriptSource)
      this.store.counts.scripts += 1
      await this.store.appendJsonl('sources/scripts.jsonl', { sessionId, path, ...params })
    } catch (error) { await this.store.warn('Debugger.getScriptSource', error, { sessionId, scriptId: params.scriptId, url: params.url }) }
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

  async drain(): Promise<void> { await Promise.all([...this.pending]) }
}
