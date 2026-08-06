import type { ArtifactStore } from './artifact-store'
import type { ActionCapture } from './action-capture'
import type { CdpClient } from './cdp'
import { sendRaw } from './cdp'
import { networkEventForJournal, type NetworkCapture } from './network-capture'
import type { SourceCapture } from './source-capture'
import { setTimeout as sleep } from 'node:timers/promises'

const TARGET_TYPES = new Set(['page', 'iframe', 'worker', 'shared_worker', 'service_worker'])

export class TargetSessionManager {
  private readonly sessions = new Map<string, { sessionId: string; ready: Promise<void> }>()
  private readonly configuring = new Map<string, Promise<void>>()
  private readonly pendingAttachments = new Set<Promise<void>>()
  private accepting = true
  private receiveSeq = 0

  constructor(
    private readonly client: CdpClient,
    private readonly store: ArtifactStore,
    private readonly network: NetworkCapture,
    private readonly sources: SourceCapture,
    private readonly actions: ActionCapture,
  ) {}

  async start(): Promise<void> {
    this.client.on('event', (message) => {
      if (!this.accepting) return
      const sessionId = message.sessionId ?? 'browser'
      const receiveSeq = ++this.receiveSeq
      void this.store.appendJsonl(`events/${sessionId}.jsonl`, {
        receiveSeq,
        at: new Date().toISOString(),
        method: message.method,
        params: this.actions.eventForJournal(
          message.method,
          networkEventForJournal(message.method, message.params),
        ),
      })
      this.network.handle(message.method, message.params, sessionId)
      this.sources.handle(message.method, message.params, message.sessionId)
      this.actions.handle(message.method, message.params, sessionId)
      if (message.method === 'Target.attachedToTarget') this.trackAttachment(this.onAttached(message.params as any))
      if (message.method === 'Runtime.consoleAPICalled') void this.store.appendJsonl('runtime/console.jsonl', { sessionId, ...message.params })
      if (message.method === 'Runtime.exceptionThrown') void this.store.appendJsonl('runtime/exceptions.jsonl', { sessionId, ...message.params })
      if (message.method.startsWith('Log.')) void this.store.appendJsonl('runtime/log.jsonl', { sessionId, method: message.method, ...message.params })
    })
    await sendRaw(this.client, 'Target.setDiscoverTargets', { discover: true })
    await sendRaw(this.client, 'Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    })
    const { targetInfos } = await sendRaw<{ targetInfos: any[] }>(this.client, 'Target.getTargets')
    await this.store.writeJson('targets/initial.json', targetInfos)
  }

  private trackAttachment(promise: Promise<void>): void {
    const tracked = promise.catch((error) => this.store.warn('Target.attachedToTarget', error))
    this.pendingAttachments.add(tracked)
    void tracked.then(
      () => this.pendingAttachments.delete(tracked),
      () => this.pendingAttachments.delete(tracked),
    )
  }

  private async onAttached(params: any): Promise<void> {
    const sessionId = String(params.sessionId)
    const target = params.targetInfo
    const ready = this.prepare(sessionId, target.type)
    this.sessions.set(String(target.targetId), { sessionId, ready })
    this.store.counts.targets += 1
    await this.store.appendJsonl('targets/graph.jsonl', { at: new Date().toISOString(), sessionId, target })
    await ready
  }

  private async prepare(sessionId: string, targetType: string): Promise<void> {
    try {
      if (TARGET_TYPES.has(targetType)) await this.configure(sessionId, targetType)
      await this.actions.configure(sessionId, targetType)
        .catch((error) => this.store.warn('actions.configure', error, { sessionId, targetType }))
      try {
        await sendRaw(this.client, 'Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        }, sessionId)
      } catch (error) {
        await this.store.warn('Target.setAutoAttach.child', error, { sessionId, targetType })
      }
    } finally {
      await sendRaw(this.client, 'Runtime.runIfWaitingForDebugger', {}, sessionId)
        .catch((error) => this.store.warn('Runtime.runIfWaitingForDebugger', error, { sessionId, targetType }))
    }
  }

  private async configure(sessionId: string, targetType: string): Promise<void> {
    const existing = this.configuring.get(sessionId)
    if (existing) return existing
    const configuring = this.configureSession(sessionId, targetType)
    this.configuring.set(sessionId, configuring)
    return configuring
  }

  private async configureSession(sessionId: string, targetType: string): Promise<void> {
    const commands: Array<[string, Record<string, unknown>]> = [
      ['Runtime.enable', {}],
      ['Debugger.enable', { maxScriptsCacheSize: 1_000_000_000 }],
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
    const networkBuffers = {
      maxTotalBufferSize: 1_000_000_000,
      maxResourceBufferSize: 100_000_000,
      maxPostDataSize: 100_000_000,
    }
    try {
      await sendRaw(this.client, 'Network.enable', {
        ...networkBuffers,
        enableDurableMessages: true,
      }, sessionId)
    } catch (error) {
      await this.store.warn('Network.enable.durable', error, { sessionId, targetType })
      try { await sendRaw(this.client, 'Network.enable', networkBuffers, sessionId) }
      catch (fallbackError) { await this.store.warn('Network.enable', fallbackError, { sessionId, targetType }) }
    }
    try {
      await sendRaw(this.client, 'Network.configureDurableMessages', {
        maxTotalBufferSize: 1_000_000_000,
        maxResourceBufferSize: 100_000_000,
      }, sessionId)
    } catch (error) {
      await this.store.warn('Network.configureDurableMessages', error, { sessionId, targetType })
    }
  }

  async createPage(url: string): Promise<{ targetId: string; sessionId: string }> {
    const { targetId } = await sendRaw<{ targetId: string }>(this.client, 'Target.createTarget', { url: 'about:blank' })
    let session = this.sessions.get(targetId)
    for (let attempt = 0; !session && attempt < 20; attempt += 1) {
      await sleep(50)
      session = this.sessions.get(targetId)
    }
    if (!session) {
      const attached = await sendRaw<{ sessionId: string }>(this.client, 'Target.attachToTarget', { targetId, flatten: true })
      const ready = this.prepare(attached.sessionId, 'page')
      session = { sessionId: attached.sessionId, ready }
      this.sessions.set(targetId, session)
    }
    await session.ready
    await sendRaw(this.client, 'Page.navigate', { url }, session.sessionId)
    return { targetId, sessionId: session.sessionId }
  }

  async finalTargets(): Promise<void> {
    const { targetInfos } = await sendRaw<{ targetInfos: any[] }>(this.client, 'Target.getTargets')
    await this.store.writeJson('targets/final.json', targetInfos)
  }

  async stopAndDrain(): Promise<void> {
    this.accepting = false
    while (this.pendingAttachments.size > 0) await Promise.all([...this.pendingAttachments])
  }
}
