import type { ArtifactStore } from './artifact-store'
import type { CdpClient } from './cdp'
import { sendRaw } from './cdp'
import { setTimeout as sleep } from 'node:timers/promises'

export class TraceCapture {
  private complete?: Promise<void>
  private resolveComplete?: () => void
  private readonly pending = new Set<Promise<void>>()
  private accepting = false
  constructor(private readonly client: CdpClient, private readonly store: ArtifactStore) {}

  async start(): Promise<void> {
    this.accepting = true
    this.complete = new Promise((resolve) => { this.resolveComplete = resolve })
    this.client.on('Tracing.dataCollected', (params) => { if (this.accepting) this.track(this.store.appendJsonl('trace/events.jsonl', params)) })
    this.client.on('Tracing.bufferUsage', (params) => { if (this.accepting) this.track(this.store.appendJsonl('trace/buffer-usage.jsonl', params)) })
    this.client.on('Tracing.tracingComplete', (params) => {
      if (this.accepting) this.track(this.store.writeJson('trace/complete.json', params).then(() => this.resolveComplete?.()))
    })
    await sendRaw(this.client, 'Tracing.start', {
      transferMode: 'ReportEvents',
      traceConfig: {
        recordMode: 'recordContinuously',
        includedCategories: [
          'devtools.timeline',
          'v8.execute',
          'blink.user_timing',
          'loading',
          'netlog',
          'disabled-by-default-devtools.timeline',
        ],
      },
    })
  }

  private track(promise: Promise<unknown>): void {
    const tracked = promise.then(() => undefined).catch((error) => this.store.warn('trace.capture', error))
    this.pending.add(tracked)
    void tracked.then(
      () => this.pending.delete(tracked),
      () => this.pending.delete(tracked),
    )
  }

  async stop(): Promise<void> {
    if (!this.complete) return
    await sendRaw(this.client, 'Tracing.end')
    await Promise.race([this.complete, sleep(5_000)])
    while (this.pending.size > 0) await Promise.all([...this.pending])
  }

  async close(): Promise<void> {
    this.accepting = false
    while (this.pending.size > 0) await Promise.all([...this.pending])
  }
}
