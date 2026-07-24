#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

interface ManifestFile {
  path: string
  bytes: number
  sha256: string
}

interface Manifest {
  schemaVersion: number
  requestedUrl?: string
  startedAt?: string
  finishedAt?: string
  counts?: Record<string, number>
  files: ManifestFile[]
}

interface AgentIndex {
  schemaVersion: number
  requestedUrl?: string
  hosts?: string[]
  requestInventory?: { count?: number; path?: string; rootOverflow?: number }
  scriptInventory?: { count?: number; path?: string; rootOverflow?: number }
  requests?: Array<{ body?: { status?: string }; status?: number; method?: string }>
  scripts?: Array<{ sourceMapPath?: string }>
  actions?: { count?: number; navigationCount?: number; valuesRedacted?: boolean }
  leads?: Record<string, unknown>
  completeness?: {
    bodyCoverage?: { eligible?: number; captured?: number; missing?: number }
    limitations?: string[]
  }
}

function usage(): never {
  console.error('Usage: cdp-inspect <capture-directory> [--verify]')
  process.exit(2)
}

async function readJson<T>(path: string): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    throw new Error(`Cannot read valid JSON from ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function safeArtifactPath(root: string, path: string): string {
  if (!path || isAbsolute(path)) throw new Error(`Unsafe manifest path: ${JSON.stringify(path)}`)
  const destination = resolve(root, path)
  const traversal = relative(root, destination)
  if (traversal.startsWith('..') || isAbsolute(traversal)) {
    throw new Error(`Manifest path escapes capture root: ${JSON.stringify(path)}`)
  }
  return destination
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolveStream, reject) => {
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', resolveStream)
    stream.on('error', reject)
  })
  return hash.digest('hex')
}

const args = process.argv.slice(2)
if (args.includes('-h') || args.includes('--help')) {
  console.log('Usage: cdp-inspect <capture-directory> [--verify]')
  process.exit(0)
}
const unknown = args.filter((arg) => arg.startsWith('-') && arg !== '--verify')
if (unknown.length > 0) usage()
const directory = args.find((arg) => !arg.startsWith('-'))
if (!directory || args.filter((arg) => !arg.startsWith('-')).length !== 1) usage()

const root = resolve(directory)
let failed = false

try {
  const manifest = await readJson<Manifest>(resolve(root, 'manifest.json'))
  if (![1, 2].includes(manifest.schemaVersion) || !Array.isArray(manifest.files)) {
    throw new Error(`Unsupported manifest schema: ${String(manifest.schemaVersion)}`)
  }

  const manifestPaths = new Set<string>()
  for (const file of manifest.files) {
    safeArtifactPath(root, file.path)
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new Error(`Invalid manifest metadata for: ${file.path}`)
    }
    if (manifestPaths.has(file.path)) throw new Error(`Duplicate manifest path: ${file.path}`)
    manifestPaths.add(file.path)
  }
  for (const required of ['agent/README.md', 'agent/index.json']) {
    if (!manifestPaths.has(required)) throw new Error(`Required agent artifact is not in manifest: ${required}`)
  }

  const indexPath = resolve(root, 'agent/index.json')
  let index: AgentIndex
  try {
    index = await readJson<AgentIndex>(indexPath)
  } catch {
    throw new Error('agent/index.json is absent or invalid. This appears to be a legacy/incomplete capture; recapture with the current cdp-scavenge version.')
  }
  if (![1, 2].includes(index.schemaVersion) || !Array.isArray(index.requests) || !Array.isArray(index.scripts)) {
    throw new Error(`Unsupported or incomplete agent index schema: ${String(index.schemaVersion)}`)
  }
  if (index.schemaVersion === 2) {
    for (const inventory of [index.requestInventory, index.scriptInventory]) {
      if (!inventory?.path || !manifestPaths.has(inventory.path)) {
        throw new Error(`Agent inventory is absent from manifest: ${inventory?.path ?? '(missing path)'}`)
      }
      safeArtifactPath(root, inventory.path)
    }
  }

  const warningsPath = resolve(root, 'warnings.jsonl')
  let warningCount = 0
  try {
    warningCount = (await readFile(warningsPath, 'utf8')).split('\n').filter(Boolean).length
  } catch {}

  const bodyCoverage = index.completeness?.bodyCoverage
  const sourceMaps = index.scripts.filter((script) => script.sourceMapPath).length
  const stateChanging = index.requests.filter((request) => request.method && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)).length
  const errors = index.requests.filter((request) => (request.status ?? 0) >= 400).length

  console.log('CDP capture inspection')
  console.log(`Root: ${root}`)
  console.log(`Requested URL: ${index.requestedUrl ?? manifest.requestedUrl ?? '(unknown)'}`)
  console.log(`Capture interval: ${manifest.startedAt ?? '(unknown)'} -> ${manifest.finishedAt ?? '(unknown)'}`)
  console.log(`Hosts (${index.hosts?.length ?? 0}): ${index.hosts?.join(', ') || '(none)'}`)
  const requestCount = index.requestInventory?.count ?? index.requests.length
  const scriptCount = index.scriptInventory?.count ?? index.scripts.length
  console.log(`Requests: ${requestCount} (${stateChanging} state-changing, ${errors} HTTP errors${index.requestInventory?.rootOverflow ? '; detailed counts cover root sample only' : ''})`)
  console.log(`Bodies: ${bodyCoverage?.captured ?? '?'} captured / ${bodyCoverage?.eligible ?? '?'} eligible; ${bodyCoverage?.missing ?? '?'} missing`)
  console.log(`Scripts: ${scriptCount}; source maps in root index: ${sourceMaps}`)
  if (index.actions) console.log(`Actions: ${index.actions.count ?? '?'} events, ${index.actions.navigationCount ?? '?'} navigations; values redacted: ${index.actions.valuesRedacted === true ? 'yes' : 'unknown'}`)
  if (index.leads && 'unavailable' in index.leads) console.log('Lead indexes: unavailable (see warnings.jsonl)')
  console.log(`Capture warnings: ${warningCount}`)
  console.log(`Manifest files: ${manifest.files.length}`)

  if ((bodyCoverage?.missing ?? 0) > 0 || warningCount > 0) {
    console.log('Coverage warning: inspect warnings.jsonl before making absence claims.')
  }

  if (args.includes('--verify')) {
    let checked = 0
    for (const file of manifest.files) {
      const path = safeArtifactPath(root, file.path)
      try {
        const metadata = await stat(path)
        const digest = await sha256(path)
        if (metadata.size !== file.bytes || digest !== file.sha256) {
          failed = true
          console.error(`INTEGRITY MISMATCH: ${file.path}`)
        }
      } catch (error) {
        failed = true
        console.error(`MISSING OR UNREADABLE: ${file.path}: ${error instanceof Error ? error.message : String(error)}`)
      }
      checked += 1
    }
    console.log(`Integrity: ${failed ? 'FAILED' : 'matches manifest'} (${checked} files checked; authenticity not established)`)
  } else {
    console.log('Integrity: not checked (rerun with --verify)')
  }
} catch (error) {
  console.error(`Inspection failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

if (failed) process.exit(1)
