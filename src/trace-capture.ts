import type { ArtifactStore } from './artifact-store'
import type { CdpClient } from './cdp'
import { sendRaw } from './cdp'

export class TraceCapture {
  private complete?: Promise<void>
  private resolveComplete?: () => void
  constructor(private readonly client: CdpClient, private readonly store: ArtifactStore) {}

  async start(): Promise<void> {
    this.complete = new Promise((resolve) => { this.resolveComplete = resolve })
    this.client.on('Tracing.dataCollected', (params) => void this.store.appendJsonl('trace/events.jsonl', params))
    this.client.on('Tracing.bufferUsage', (params) => void this.store.appendJsonl('trace/buffer-usage.jsonl', params))
    this.client.on('Tracing.tracingComplete', (params) => {
      void this.store.writeJson('trace/complete.json', params)
      this.resolveComplete?.()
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

  async stop(): Promise<void> {
    if (!this.complete) return
    await sendRaw(this.client, 'Tracing.end')
    await Promise.race([this.complete, Bun.sleep(5_000)])
  }
}
