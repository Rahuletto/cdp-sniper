import { createHash } from 'node:crypto'
import { appendFile, mkdir, open, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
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
        await Bun.file(root).delete()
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
    const destination = this.path(relativePath)
    await mkdir(dirname(destination), { recursive: true })
    const temporary = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`
    await writeFile(temporary, value)
    await rename(temporary, destination)
    return relativePath
  }

  appendJsonl(relativePath: string, value: unknown): Promise<void> {
    const previous = this.appendChains.get(relativePath) ?? Promise.resolve()
    const current = previous.then(async () => {
      const destination = this.path(relativePath)
      await mkdir(dirname(destination), { recursive: true })
      await appendFile(destination, `${JSON.stringify(value)}\n`)
    })
    this.appendChains.set(relativePath, current.catch(() => undefined))
    return current
  }

  async writeContent(directory: string, value: Uint8Array, extension = ''): Promise<string> {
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

  async warn(scope: string, error: unknown, detail?: unknown): Promise<void> {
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
    await Promise.all(this.appendChains.values())
  }

  async finalize(metadata: Record<string, unknown> = {}): Promise<void> {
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
    await this.writeJson('manifest.json', {
      schemaVersion: 1,
      requestedUrl: this.requestedUrl,
      startedAt: this.startedAt,
      finishedAt: new Date().toISOString(),
      counts: this.counts,
      ...metadata,
      files: manifestFiles.sort((a, b) => a.path.localeCompare(b.path)),
    })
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
