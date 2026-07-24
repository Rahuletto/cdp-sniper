import { createHash } from 'node:crypto'
import { appendFile, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, join, relative } from 'node:path'
import type { CaptureCounts, CaptureWarning } from './types'

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/[^a-zA-Z0-9.-]+/g, '_') || 'capture'
  } catch {
    return 'capture'
  }
}

async function walk(path: string): Promise<string[]> {
  const result: string[] = []
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.name === 'manifest.json') continue
    const child = join(path, entry.name)
    if (entry.isDirectory()) result.push(...await walk(child))
    else if (entry.isFile()) result.push(child)
  }
  return result
}

export class ArtifactStore {
  readonly root: string
  readonly startedAt = new Date().toISOString()
  readonly counts: CaptureCounts = {
    targets: 0,
    requests: 0,
    bodies: 0,
    scripts: 0,
    stylesheets: 0,
    websocketFrames: 0,
    warnings: 0,
  }
  private readonly appendChains = new Map<string, Promise<void>>()
  private readonly pendingWrites = new Set<Promise<unknown>>()
  private readonly activeWriters = new Set<ContentWriter>()
  private pendingWriterCreations = 0
  private appendFailure?: unknown
  private sealed = false

  private constructor(root: string, readonly requestedUrl: string) {
    this.root = root
  }

  static async create(baseDir: string, requestedUrl: string): Promise<ArtifactStore> {
    await mkdir(baseDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const prefix = `${stamp}-${safeHost(requestedUrl)}`
    let root = join(baseDir, prefix)
    for (let suffix = 1; ; suffix += 1) {
      try {
        const handle = await open(root, 'wx')
        await handle.close()
        await unlink(root)
        await mkdir(root)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        root = join(baseDir, `${prefix}-${suffix}`)
      }
    }
    return new ArtifactStore(root, requestedUrl)
  }

  path(relativePath: string): string {
    return join(this.root, relativePath)
  }

  async writeJson(relativePath: string, value: unknown): Promise<string> {
    return this.write(relativePath, `${JSON.stringify(value, null, 2)}\n`)
  }

  async write(relativePath: string, value: string | Uint8Array): Promise<string> {
    if (this.sealed) throw new Error('Artifact store is sealed')
    const pending = this.writeAtomic(relativePath, value)
    this.pendingWrites.add(pending)
    void pending.then(
      () => this.pendingWrites.delete(pending),
      () => this.pendingWrites.delete(pending),
    )
    return pending
  }

  private async writeAtomic(relativePath: string, value: string | Uint8Array): Promise<string> {
    const destination = this.path(relativePath)
    await mkdir(dirname(destination), { recursive: true })
    const temporary = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`
    await writeFile(temporary, value)
    await rename(temporary, destination)
    return relativePath
  }

  appendJsonl(relativePath: string, value: unknown): Promise<void> {
    if (this.sealed) return Promise.reject(new Error('Artifact store is sealed'))
    const previous = this.appendChains.get(relativePath) ?? Promise.resolve()
    const current = previous.then(async () => {
      const destination = this.path(relativePath)
      await mkdir(dirname(destination), { recursive: true })
      await appendFile(destination, `${JSON.stringify(value)}\n`)
    })
    const observed = current.catch((error) => { this.appendFailure ??= error })
    this.appendChains.set(relativePath, observed)
    return observed
  }

  async writeContent(directory: string, value: Uint8Array, extension = ''): Promise<string> {
    if (this.sealed) throw new Error('Artifact store is sealed')
    const cleanExtension = extension && extension.startsWith('.') ? extension : extension ? `.${extension}` : ''
    const relativePath = `${directory}/${sha256(value)}${cleanExtension}`
    const destination = this.path(relativePath)
    try {
      await stat(destination)
      return relativePath
    } catch {}
    await this.write(relativePath, value)
    return relativePath
  }

  async createContentWriter(directory: string, extension = ''): Promise<ContentWriter> {
    if (this.sealed) throw new Error('Artifact store is sealed')
    this.pendingWriterCreations += 1
    let temporaryPath: string | undefined
    let handle: FileHandle | undefined
    try {
      const temporaryDirectory = this.path('.tmp')
      await mkdir(temporaryDirectory, { recursive: true })
      temporaryPath = join(temporaryDirectory, crypto.randomUUID())
      handle = await open(temporaryPath, 'wx')
      if (this.sealed) {
        await handle.close()
        handle = undefined
        await unlink(temporaryPath).catch(() => undefined)
        throw new Error('Artifact store is sealed')
      }
      let writer!: ContentWriter
      writer = new ContentWriter(
        this.root,
        directory,
        extension,
        temporaryPath,
        handle,
        () => this.sealed,
        () => this.activeWriters.delete(writer),
      )
      this.activeWriters.add(writer)
      return writer
    } catch (error) {
      await handle?.close().catch(() => undefined)
      if (temporaryPath) await unlink(temporaryPath).catch(() => undefined)
      throw error
    } finally {
      this.pendingWriterCreations -= 1
    }
  }

  async warn(scope: string, error: unknown, detail?: unknown): Promise<void> {
    if (this.sealed) throw new Error('Artifact store is sealed')
    this.counts.warnings += 1
    const warning: CaptureWarning = {
      at: new Date().toISOString(),
      scope,
      message: error instanceof Error ? error.message : String(error),
      ...(detail === undefined ? {} : { detail }),
    }
    await this.appendJsonl('warnings.jsonl', warning)
  }

  async flush(): Promise<void> {
    while (this.pendingWrites.size > 0) await Promise.all(this.pendingWrites)
    await Promise.all(this.appendChains.values())
    while (this.pendingWrites.size > 0) await Promise.all(this.pendingWrites)
    if (this.appendFailure) throw this.appendFailure
  }

  async finalize(metadata: Record<string, unknown> = {}): Promise<void> {
    this.sealed = true
    if (this.pendingWriterCreations > 0) throw new Error(`Cannot finalize with ${this.pendingWriterCreations} pending content writer creation(s)`)
    if (this.activeWriters.size > 0) throw new Error(`Cannot finalize with ${this.activeWriters.size} active content writer(s)`)
    await this.flush()
    const files = await walk(this.root)
    const manifestFiles = await Promise.all(files.map(async (file) => {
      const body = await readFile(file)
      return {
        path: relative(this.root, file),
        bytes: body.byteLength,
        sha256: sha256(body),
      }
    }))
    await this.writeAtomic('manifest.json', `${JSON.stringify({
      schemaVersion: 2,
      requestedUrl: this.requestedUrl,
      startedAt: this.startedAt,
      finishedAt: new Date().toISOString(),
      counts: this.counts,
      ...metadata,
      files: manifestFiles.sort((a, b) => a.path.localeCompare(b.path)),
    }, null, 2)}\n`)
  }
}

export class ContentWriter {
  private readonly hash = createHash('sha256')
  private chain = Promise.resolve()
  private byteLength = 0
  private closed = false

  constructor(
    private readonly root: string,
    private readonly directory: string,
    private readonly extension: string,
    private readonly temporaryPath: string,
    private readonly handle: FileHandle,
    private readonly isStoreSealed: () => boolean = () => false,
    private readonly onClose: () => void = () => undefined,
  ) {}

  get bytes(): number { return this.byteLength }

  append(value: Uint8Array): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Content writer is closed'))
    if (this.isStoreSealed()) return Promise.reject(new Error('Artifact store is sealed'))
    const chunk = Buffer.from(value)
    this.byteLength += chunk.byteLength
    this.hash.update(chunk)
    this.chain = this.chain.then(async () => {
      let offset = 0
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await this.handle.write(chunk, offset, chunk.byteLength - offset, null)
        if (bytesWritten <= 0) throw new Error('Content writer made no progress')
        offset += bytesWritten
      }
    })
    return this.chain
  }

  async finish(): Promise<{ path: string; bytes: number }> {
    if (this.closed) throw new Error('Content writer is closed')
    if (this.isStoreSealed()) {
      await this.discard()
      throw new Error('Artifact store is sealed')
    }
    this.closed = true
    try {
      await this.chain
      await this.handle.close()
      const cleanExtension = this.extension && this.extension.startsWith('.')
        ? this.extension
        : this.extension ? `.${this.extension}` : ''
      const relativePath = `${this.directory}/${this.hash.digest('hex')}${cleanExtension}`
      const destination = join(this.root, relativePath)
      await mkdir(dirname(destination), { recursive: true })
      try {
        await stat(destination)
        await unlink(this.temporaryPath)
      } catch {
        await rename(this.temporaryPath, destination)
      }
      return { path: relativePath, bytes: this.byteLength }
    } catch (error) {
      await this.handle.close().catch(() => undefined)
      await unlink(this.temporaryPath).catch(() => undefined)
      throw error
    } finally {
      this.onClose()
    }
  }

  async discard(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.chain.catch(() => undefined)
    await this.handle.close().catch(() => undefined)
    await unlink(this.temporaryPath).catch(() => undefined)
    this.onClose()
  }
}

export function extensionFor(url: string, mimeType = ''): string {
  const urlExtension = extname(new URL(url, 'http://invalid').pathname)
  if (urlExtension && urlExtension.length <= 12) return urlExtension
  const mime = mimeType.split(';', 1)[0]?.trim().toLowerCase()
  const known: Record<string, string> = {
    'application/json': '.json',
    'application/javascript': '.js',
    'text/javascript': '.js',
    'text/css': '.css',
    'text/html': '.html',
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/svg+xml': '.svg',
  }
  return known[mime ?? ''] ?? ''
}

export function safeLabel(value: string): string {
  return basename(value).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'artifact'
}
