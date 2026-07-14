import type { ArtifactStore } from './artifact-store'
import type { CdpClient } from './cdp'
import { sendRaw } from './cdp'
import type { NetworkCapture } from './network-capture'
import type { SourceCapture } from './source-capture'

const TARGET_TYPES = new Set(['page', 'iframe', 'worker', 'shared_worker', 'service_worker'])

export class TargetSessionManager {
  private readonly sessions = new Map<string, string>()
  private readonly configuring = new Set<string>()

  constructor(
    private readonly client: CdpClient,
    private readonly store: ArtifactStore,
    private readonly network: NetworkCapture,
    private readonly sources: SourceCapture,
  ) {}

  async start(): Promise<void> {
    this.client.on('event', (message) => {
      const sessionId = message.sessionId ?? 'browser'
      void this.store.appendJsonl(`events/${sessionId}.jsonl`, {
        at: new Date().toISOString(), method: message.method, params: message.params,
      })
      this.network.handle(message.method, message.params, sessionId)
      this.sources.handle(message.method, message.params, message.sessionId)
      if (message.method === 'Target.attachedToTarget') void this.onAttached(message.params as any)
      if (message.method === 'Runtime.consoleAPICalled') void this.store.appendJsonl('runtime/console.jsonl', { sessionId, ...message.params })
      if (message.method === 'Runtime.exceptionThrown') void this.store.appendJsonl('runtime/exceptions.jsonl', { sessionId, ...message.params })
      if (message.method.startsWith('Log.')) void this.store.appendJsonl('runtime/log.jsonl', { sessionId, method: message.method, ...message.params })
    })
    await sendRaw(this.client, 'Target.setDiscoverTargets', { discover: true })
    await sendRaw(this.client, 'Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    })
    const { targetInfos } = await sendRaw<{ targetInfos: any[] }>(this.client, 'Target.getTargets')
    await this.store.writeJson('targets/initial.json', targetInfos)
  }

  private async onAttached(params: any): Promise<void> {
    const sessionId = String(params.sessionId)
    const target = params.targetInfo
    this.sessions.set(String(target.targetId), sessionId)
    this.store.counts.targets += 1
    await this.store.appendJsonl('targets/graph.jsonl', { at: new Date().toISOString(), sessionId, target })
    if (TARGET_TYPES.has(target.type)) await this.configure(sessionId, target.type)
  }

  private async configure(sessionId: string, targetType: string): Promise<void> {
    if (this.configuring.has(sessionId)) return
    this.configuring.add(sessionId)
    const commands: Array<[string, Record<string, unknown>]> = [
      ['Runtime.enable', {}],
      ['Debugger.enable', { maxScriptsCacheSize: 1_000_000_000 }],
      ['Network.enable', { maxTotalBufferSize: 1_000_000_000, maxResourceBufferSize: 100_000_000, maxPostDataSize: 100_000_000 }],
      ['Log.enable', {}],
      ['Performance.enable', {}],
      ['Security.enable', {}],
    ]
    if (targetType === 'page' || targetType === 'iframe') {
      commands.push(['Page.enable', {}], ['DOM.enable', {}], ['CSS.enable', {}], ['ServiceWorker.enable', {}])
    }
    await Promise.all(commands.map(async ([method, params]) => {
      try { await sendRaw(this.client, method, params, sessionId) }
      catch (error) { await this.store.warn(method, error, { sessionId, targetType }) }
    }))
  }

  async createPage(url: string): Promise<{ targetId: string; sessionId: string }> {
    const { targetId } = await sendRaw<{ targetId: string }>(this.client, 'Target.createTarget', { url: 'about:blank' })
    let sessionId = this.sessions.get(targetId)
    for (let attempt = 0; !sessionId && attempt < 20; attempt += 1) {
      await Bun.sleep(50)
      sessionId = this.sessions.get(targetId)
    }
    if (!sessionId) {
      const attached = await sendRaw<{ sessionId: string }>(this.client, 'Target.attachToTarget', { targetId, flatten: true })
      sessionId = attached.sessionId
      this.sessions.set(targetId, sessionId)
      await this.configure(sessionId, 'page')
    }
    await sendRaw(this.client, 'Page.navigate', { url }, sessionId)
    return { targetId, sessionId }
  }

  async finalTargets(): Promise<void> {
    const { targetInfos } = await sendRaw<{ targetInfos: any[] }>(this.client, 'Target.getTargets')
    await this.store.writeJson('targets/final.json', targetInfos)
  }
}
