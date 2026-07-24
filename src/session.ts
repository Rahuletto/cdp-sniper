import { ArtifactStore } from './artifact-store'
import { ActionCapture } from './action-capture'
import { writeAgentReport } from './agent-report'
import { connectBrowser } from './browser'
import { NetworkCapture } from './network-capture'
import { capturePageMetadata, capturePageSnapshot, captureStorage } from './snapshot'
import { SourceCapture } from './source-capture'
import { TargetSessionManager } from './target-session'
import { TraceCapture } from './trace-capture'
import type { CliOptions } from './types'
import { setTimeout as sleep } from 'node:timers/promises'

async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}

async function waitForWindow(options: CliOptions, controller: AbortController): Promise<void> {
  if (!options.interactive) {
    await Promise.race([sleep(options.durationMs), waitForAbort(controller.signal)])
    return
  }
  process.stdout.write('Capturing. Browse/interact now. Send SIGINT or SIGTERM to stop and dump all artifacts.\n')
  await waitForAbort(controller.signal)
}

export async function runCapture(options: CliOptions): Promise<ArtifactStore> {
  const started = performance.now()
  const store = await ArtifactStore.create(options.out, options.url)
  const browser = await connectBrowser(options, store)
  const network = new NetworkCapture(browser.client, store)
  const sources = new SourceCapture(browser.client, store, options.fetchSourceMaps)
  const actions = new ActionCapture(browser.client, store)
  const targets = new TargetSessionManager(browser.client, store, network, sources, actions)
  const trace = new TraceCapture(browser.client, store)
  let pageSessionId: string | undefined
  let finishPromise: Promise<void> | undefined
  const stopController = new AbortController()

  const finish = async (): Promise<void> => {
    if (finishPromise) return finishPromise
    finishPromise = (async () => {
      try {
        if (pageSessionId) {
          await capturePageMetadata(browser.client, pageSessionId, store)
            .catch((error) => store.warn('page-metadata', error))
          if (options.snapshots) {
            await capturePageSnapshot(browser.client, pageSessionId, store)
              .catch((error) => store.warn('page-snapshots', error))
          }
          await captureStorage(browser.client, pageSessionId, store)
            .catch((error) => store.warn('storage', error))
        }
        if (options.trace) await trace.stop().catch((error) => store.warn('Tracing.end', error))
        await targets.finalTargets().catch((error) => store.warn('Target.getTargets', error))
        await targets.stopAndDrain().catch((error) => store.warn('targets.stop', error))
        await actions.stop().catch((error) => store.warn('actions.stop', error))
        await network.finishOpen()
        await network.drain()
        await sources.drain()
        await network.writeExchanges()
      } finally {
        await browser.close().catch((error) => store.warn('browser.close', error))
        await trace.close().catch((error) => store.warn('trace.close', error))
      }
      await store.flush()
      await writeAgentReport(store, network, sources, actions).catch((error) => store.warn('agent-report', error))
      await store.finalize({
        cdpEndpoint: browser.endpoint,
        launchedBrowser: browser.launched,
        executable: browser.executable,
        snapshots: options.snapshots,
        activeSourceMapFetch: options.fetchSourceMaps,
        elapsedMs: Math.round(performance.now() - started),
      })
    })()
    return finishPromise
  }

  const signal = (): void => { stopController.abort() }
  process.on('SIGINT', signal)
  process.on('SIGTERM', signal)
  try {
    const version = await browser.client.Browser.getVersion()
    await store.writeJson('browser/version.json', version)
    await targets.start()
    if (options.trace) await trace.start().catch((error) => store.warn('Tracing.start', error))
    const page = await targets.createPage(options.url)
    pageSessionId = page.sessionId
    await store.writeJson('page/primary-target.json', page)
    await waitForWindow(options, stopController)
    await sleep(500)
    await finish()
    return store
  } catch (error) {
    await store.warn('session', error)
    await finish()
    throw error
  } finally {
    process.off('SIGINT', signal)
    process.off('SIGTERM', signal)
  }
}
