import type { ArtifactStore } from './artifact-store'
import type { CdpClient } from './cdp'
import { sendRaw } from './cdp'

async function attempt<T>(store: ArtifactStore, scope: string, operation: () => Promise<T>): Promise<T | undefined> {
  try { return await operation() }
  catch (error) { await store.warn(scope, error); return undefined }
}

export async function capturePageSnapshot(client: CdpClient, sessionId: string, store: ArtifactStore): Promise<void> {
  const dom = await attempt(store, 'DOMSnapshot.captureSnapshot', () => sendRaw(client, 'DOMSnapshot.captureSnapshot', {
    computedStyles: [], includePaintOrder: true, includeDOMRects: true, includeBlendedBackgroundColors: true,
  }, sessionId))
  if (dom) await store.writeJson('page/dom-snapshot.json', dom)

  const mhtml = await attempt(store, 'Page.captureSnapshot', () => sendRaw<{ data: string }>(client, 'Page.captureSnapshot', { format: 'mhtml' }, sessionId))
  if (mhtml) await store.write('page/page.mhtml', mhtml.data)

  const html = await attempt(store, 'Runtime.evaluate.html', () => sendRaw<any>(client, 'Runtime.evaluate', {
    expression: 'document.documentElement.outerHTML', returnByValue: true,
  }, sessionId))
  if (html?.result?.value) await store.write('page/page.html', String(html.result.value))

  const screenshot = await attempt(store, 'Page.captureScreenshot', () => sendRaw<{ data: string }>(client, 'Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true, fromSurface: true,
  }, sessionId))
  if (screenshot) await store.write('page/screenshot.png', Buffer.from(screenshot.data, 'base64'))

  const commands = [
    ['page/accessibility.json', 'Accessibility.getFullAXTree', {}],
    ['page/layout.json', 'Page.getLayoutMetrics', {}],
  ] as const
  for (const [path, method, params] of commands) {
    const value = await attempt(store, method, () => sendRaw(client, method, params, sessionId))
    if (value) await store.writeJson(path, value)
  }
}

export async function capturePageMetadata(client: CdpClient, sessionId: string, store: ArtifactStore): Promise<void> {
  const commands = [
    ['page/navigation-history.json', 'Page.getNavigationHistory', {}],
    ['page/frame-tree.json', 'Page.getFrameTree', {}],
    ['page/resource-tree.json', 'Page.getResourceTree', {}],
    ['page/performance.json', 'Performance.getMetrics', {}],
  ] as const
  for (const [path, method, params] of commands) {
    const value = await attempt(store, method, () => sendRaw(client, method, params, sessionId))
    if (value) await store.writeJson(path, value)
  }
}

export async function captureStorage(client: CdpClient, sessionId: string, store: ArtifactStore): Promise<void> {
  const expression = `(async () => {
    const copy = s => Object.fromEntries(Array.from({length:s.length},(_,i)=>[s.key(i),s.getItem(s.key(i))]));
    const cacheDump = {};
    if (globalThis.caches) for (const name of await caches.keys()) {
      const cache = await caches.open(name); cacheDump[name] = await Promise.all((await cache.keys()).map(async r => ({request:{url:r.url,method:r.method,headers:Object.fromEntries(r.headers)},response:await cache.match(r).then(x=>x?({status:x.status,statusText:x.statusText,headers:Object.fromEntries(x.headers)}):null)})));
    }
    return {url:location.href,origin:location.origin,localStorage:copy(localStorage),sessionStorage:copy(sessionStorage),caches:cacheDump,indexedDBDatabases:indexedDB.databases?await indexedDB.databases():[]};
  })()`
  const result = await attempt(store, 'Runtime.evaluate.storage', () => sendRaw<any>(client, 'Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true,
  }, sessionId))
  if (result?.result?.value) {
    await store.writeJson('storage/origin.json', result.result.value)
    const cookies = await attempt(store, 'Network.getCookies', () => sendRaw(client, 'Network.getCookies', {
      urls: [String(result.result.value.url)],
    }, sessionId))
    if (cookies) await store.writeJson('storage/cookies.json', cookies)
  }
}
