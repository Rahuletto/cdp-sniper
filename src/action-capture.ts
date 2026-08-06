import type { ArtifactStore } from './artifact-store'
import type { CdpClient } from './cdp'
import { sendRaw } from './cdp'
import { access } from 'node:fs/promises'

const WORLD_NAME = 'cdp-scavenge-actions'
const MAX_PAYLOAD_BYTES = 16_384
const ALLOWED_KEYS = new Set([
  'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6',
  'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
])

export interface ActionSummary {
  count: number
  navigationCount: number
  byType: Record<string, number>
  path: string
  navigationPath: string
  valuesRedacted: true
}

interface SessionInstrumentation {
  scriptId: string
  contexts: Set<number>
}

function injectedSource(bindingName: string, stopKey: string): string {
  return `(() => {
    if (globalThis[${JSON.stringify(stopKey)}]) return;
    const binding = globalThis[${JSON.stringify(bindingName)}];
    if (typeof binding !== 'function') return;
    const clean = value => typeof value === 'string' && value.length > 0 && value.length <= 80 && !/@/.test(value) && !/[A-Za-z0-9_-]{32,}/.test(value);
    const esc = value => CSS.escape(String(value));
    const localSelector = element => {
      for (const name of ['data-testid','data-test','data-qa','data-cy','data-test-id','data-qa-id','data-testing']) {
        const value = element.getAttribute?.(name); if (clean(value)) return '[' + name + '="' + esc(value) + '"]';
      }
      if (clean(element.id)) return '#' + esc(element.id);
      const name = element.getAttribute?.('name');
      if (clean(name)) return element.localName + '[name="' + esc(name) + '"]';
      let part = element.localName || 'element';
      const type = element.getAttribute?.('type');
      if (clean(type)) part += '[type="' + esc(type) + '"]';
      const parent = element.parentElement;
      if (parent) {
        const peers = Array.from(parent.children).filter(x => x.localName === element.localName);
        if (peers.length > 1) part += ':nth-of-type(' + (peers.indexOf(element) + 1) + ')';
      }
      return part;
    };
    const selectors = target => {
      if (!(target instanceof Element)) return [];
      const chain = [];
      let element = target;
      for (;;) {
        const parts = [];
        let current = element;
        for (let depth = 0; current && depth < 5; depth += 1) {
          const part = localSelector(current); parts.unshift(part);
          const root = current.getRootNode();
          if (root.querySelectorAll && root.querySelectorAll(parts.join(' > ')).length === 1) break;
          current = current.parentElement;
        }
        chain.unshift(parts.join(' > '));
        const root = element.getRootNode();
        if (!(root instanceof ShadowRoot)) break;
        element = root.host;
      }
      return chain;
    };
    const emit = value => { try { binding(JSON.stringify({...value, epochMs: performance.timeOrigin + performance.now(), url: location.href})); } catch {} };
    const listeners = [];
    const on = (name, handler, options = true) => { addEventListener(name, handler, options); listeners.push([name, handler, options]); };
    const target = event => event.composedPath?.()[0] || event.target;
    on('click', event => { if (event.isTrusted) emit({type:'click',selectors:selectors(target(event)),button:event.button,offsetX:event.offsetX,offsetY:event.offsetY}); });
    on('dblclick', event => { if (event.isTrusted) emit({type:'doubleClick',selectors:selectors(target(event)),button:event.button,offsetX:event.offsetX,offsetY:event.offsetY}); });
    const timers = new WeakMap();
    on('input', event => {
      if (!event.isTrusted) return;
      const element = target(event); if (!(element instanceof Element)) return;
      clearTimeout(timers.get(element));
      timers.set(element, setTimeout(() => {
        const inputType = String(element.getAttribute?.('type') || element.localName || 'text').toLowerCase();
        const checked = 'checked' in element ? Boolean(element.checked) : undefined;
        const length = 'value' in element ? String(element.value).length : String(element.textContent || '').length;
        emit({type:'change',selectors:selectors(element),value:{redacted:true,kind:inputType,length,...(checked === undefined ? {} : {checked})}});
      }, 250));
    });
    on('keydown', event => { if (event.isTrusted && ${JSON.stringify([...ALLOWED_KEYS])}.includes(event.key)) emit({type:'keyDown',key:event.key}); });
    on('keyup', event => { if (event.isTrusted && ${JSON.stringify([...ALLOWED_KEYS])}.includes(event.key)) emit({type:'keyUp',key:event.key}); });
    on('submit', event => { if (event.isTrusted) emit({type:'submit',selectors:selectors(target(event))}); });
    let lastScroll = 0;
    on('scroll', event => {
      if (!event.isTrusted || performance.now() - lastScroll < 250) return; lastScroll = performance.now();
      const element = event.target === document ? document.scrollingElement : target(event);
      emit({type:'scroll',selectors:element === document.scrollingElement ? [] : selectors(element),x:element?.scrollLeft || scrollX,y:element?.scrollTop || scrollY});
    }, {capture:true,passive:true});
    on('beforeunload', event => { if (event.isTrusted) emit({type:'beforeunload'}); });
    globalThis[${JSON.stringify(stopKey)}] = () => { for (const [name, handler, options] of listeners) removeEventListener(name, handler, options); delete globalThis[${JSON.stringify(stopKey)}]; };
  })()`
}

function safeSelector(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 512
    && !/@/.test(value)
    && !/[A-Za-z0-9_-]{64,}/.test(value)
}

function safeUrl(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || value.length > 16_384) return {}
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) return { urlScheme: url.protocol }
    const queryParameters = [...new Set(url.searchParams.keys())]
      .filter((name) => /^[A-Za-z_][A-Za-z0-9_.\[\]-]{0,79}$/.test(name))
      .sort()
    url.username = ''
    url.password = ''
    url.pathname = url.pathname.split('/').map((segment) => {
      let decoded = segment
      try { decoded = decodeURIComponent(segment) } catch {}
      return decoded.includes('@') || decoded.length > 64 ? ':redacted' : segment
    }).join('/')
    url.search = ''
    url.hash = ''
    return { url: url.href, ...(queryParameters.length > 0 ? { queryParameters } : {}) }
  } catch { return {} }
}

export function normalizeAction(value: any): Record<string, unknown> | undefined {
  const type = String(value?.type ?? '')
  if (!['click', 'doubleClick', 'change', 'keyDown', 'keyUp', 'submit', 'scroll', 'beforeunload'].includes(type)) return undefined
  const action: Record<string, unknown> = {
    type,
    ...(typeof value.epochMs === 'number' ? { epochMs: value.epochMs } : {}),
    ...safeUrl(value.url),
  }
  if (Array.isArray(value.selectors)) {
    const selectors = value.selectors.filter(safeSelector).slice(0, 8)
    if (selectors.length > 0) action.selectors = selectors
  }
  if (type === 'click' || type === 'doubleClick') {
    if (Number.isFinite(value.offsetX)) action.offsetX = value.offsetX
    if (Number.isFinite(value.offsetY)) action.offsetY = value.offsetY
    if (Number.isInteger(value.button)) action.button = value.button
  } else if (type === 'change') {
    action.value = {
      redacted: true,
      kind: String(value.value?.kind ?? 'unknown').slice(0, 32),
      ...(Number.isSafeInteger(value.value?.length) ? { length: value.value.length } : {}),
      ...(typeof value.value?.checked === 'boolean' ? { checked: value.value.checked } : {}),
    }
  } else if (type === 'keyDown' || type === 'keyUp') {
    if (!ALLOWED_KEYS.has(value.key)) return undefined
    action.key = value.key
  } else if (type === 'scroll') {
    if (Number.isFinite(value.x)) action.x = value.x
    if (Number.isFinite(value.y)) action.y = value.y
  }
  return action
}

export class ActionCapture {
  private readonly bindingName = `__cdpScavenge_${crypto.randomUUID().replaceAll('-', '')}`
  private readonly stopKey = `__cdpScavengeStop_${crypto.randomUUID().replaceAll('-', '')}`
  private readonly sessions = new Map<string, SessionInstrumentation>()
  private readonly contexts = new Map<number, { sessionId: string; frameId?: string }>()
  private readonly counts = new Map<string, number>()
  private readonly pending = new Set<Promise<void>>()
  private sequence = 0
  private navigationCount = 0
  private accepting = true

  constructor(private readonly client: CdpClient, private readonly store: ArtifactStore) {}

  async configure(sessionId: string, targetType: string): Promise<void> {
    if (targetType !== 'page' && targetType !== 'iframe') return
    await sendRaw(this.client, 'Runtime.addBinding', {
      name: this.bindingName,
      executionContextName: WORLD_NAME,
    }, sessionId)
    const { identifier } = await sendRaw<{ identifier: string }>(this.client, 'Page.addScriptToEvaluateOnNewDocument', {
      source: injectedSource(this.bindingName, this.stopKey),
      worldName: WORLD_NAME,
      runImmediately: true,
    }, sessionId)
    const contexts = new Set([...this.contexts].flatMap(([contextId, context]) => context.sessionId === sessionId ? [contextId] : []))
    this.sessions.set(sessionId, { scriptId: identifier, contexts })
  }

  handle(method: string, params: any, sessionId: string): void {
    if (!this.accepting) return
    if (method === 'Runtime.executionContextCreated' && params.context?.name === WORLD_NAME) {
      const contextId = Number(params.context.id)
      const frameId = params.context.auxData?.frameId
      this.contexts.set(contextId, { sessionId, ...(frameId ? { frameId: String(frameId) } : {}) })
      this.sessions.get(sessionId)?.contexts.add(contextId)
      return
    }
    if (method === 'Runtime.executionContextDestroyed') {
      this.contexts.delete(Number(params.executionContextId))
      return
    }
    if (method === 'Runtime.bindingCalled' && params.name === this.bindingName) {
      this.track(this.recordBinding(params, sessionId))
      return
    }
    if (method === 'Page.frameNavigated' || method === 'Page.navigatedWithinDocument') {
      const frame = params.frame ?? params
      this.navigationCount += 1
      this.track(this.store.appendJsonl('actions/navigations.jsonl', {
        seq: ++this.sequence,
        at: new Date().toISOString(),
        sessionId,
        type: method === 'Page.frameNavigated' ? 'navigate' : 'same-document-navigation',
        frameId: frame.id ?? params.frameId,
        loaderId: frame.loaderId,
        ...safeUrl(frame.url ?? params.url),
      }))
    }
  }

  eventForJournal(method: string, params: any): unknown {
    if (method === 'Runtime.bindingCalled' && params?.name === this.bindingName) {
      const { payload: _payload, ...metadata } = params
      return { ...metadata, payloadStoredSeparately: true }
    }
    return params
  }

  private track(promise: Promise<void>): void {
    const tracked = promise.catch((error) => this.store.warn('actions.capture', error))
    this.pending.add(tracked)
    void tracked.then(
      () => this.pending.delete(tracked),
      () => this.pending.delete(tracked),
    )
  }

  private async recordBinding(params: any, fallbackSessionId: string): Promise<void> {
    if (typeof params.payload !== 'string' || Buffer.byteLength(params.payload) > MAX_PAYLOAD_BYTES) return
    let raw: unknown
    try { raw = JSON.parse(params.payload) } catch { return }
    const action = normalizeAction(raw)
    if (!action) return
    const contextId = Number(params.executionContextId)
    const context = this.contexts.get(contextId)
    const type = String(action.type)
    this.counts.set(type, (this.counts.get(type) ?? 0) + 1)
    await this.store.appendJsonl('actions/events.jsonl', {
      seq: ++this.sequence,
      at: new Date().toISOString(),
      sessionId: context?.sessionId ?? fallbackSessionId,
      executionContextId: contextId,
      ...(context?.frameId ? { frameId: context.frameId } : {}),
      ...action,
    })
  }

  async stop(): Promise<void> {
    this.accepting = false
    await Promise.all([...this.sessions].map(async ([sessionId, instrumentation]) => {
      await Promise.all([...instrumentation.contexts].map((contextId) => sendRaw(this.client, 'Runtime.evaluate', {
        expression: `globalThis[${JSON.stringify(this.stopKey)}]?.()`,
        contextId,
      }, sessionId).catch(() => undefined)))
      await sendRaw(this.client, 'Page.removeScriptToEvaluateOnNewDocument', {
        identifier: instrumentation.scriptId,
      }, sessionId).catch(() => undefined)
      await sendRaw(this.client, 'Runtime.removeBinding', { name: this.bindingName }, sessionId).catch(() => undefined)
    }))
    while (this.pending.size > 0) await Promise.all([...this.pending])
    for (const path of ['actions/events.jsonl', 'actions/navigations.jsonl']) {
      try { await access(this.store.path(path)) }
      catch { await this.store.write(path, '') }
    }
  }

  summary(): ActionSummary {
    return {
      count: [...this.counts.values()].reduce((sum, count) => sum + count, 0),
      navigationCount: this.navigationCount,
      byType: Object.fromEntries([...this.counts].sort(([a], [b]) => a.localeCompare(b))),
      path: 'actions/events.jsonl',
      navigationPath: 'actions/navigations.jsonl',
      valuesRedacted: true,
    }
  }
}
