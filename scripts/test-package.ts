import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const root = resolve(import.meta.dir, '..')
const temporary = await mkdtemp(join(tmpdir(), 'cdp-scavenge-package-'))

async function run(command: string, args: string[], cwd = root, env = process.env): Promise<string> {
  const result = await exec(command, args, { cwd, env, maxBuffer: 10 * 1024 * 1024 })
  return result.stdout
}

try {
  const packedOutput = await run('npm', ['pack', '--silent', '--pack-destination', temporary])
  const filename = packedOutput.trim().split('\n').findLast((line) => line.endsWith('.tgz'))
  if (!filename) throw new Error(`npm pack did not return a tarball name: ${packedOutput}`)
  const tarball = join(temporary, filename)
  const installRoot = join(temporary, 'install')
  await mkdir(installRoot)
  await run('npm', ['install', '--silent', '--prefix', installRoot, tarball])

  const node = process.env.NODE_BINARY ?? 'node'
  const nodePath = (await run('which', [node])).trim()
  const runtimePath = [dirname(nodePath), '/usr/bin', '/bin'].join(delimiter)
  const environment = { ...process.env, PATH: runtimePath }
  const packageRoot = join(installRoot, 'node_modules/cdp-scavenge')
  for (const entry of ['cli.js', 'query-cli.js', 'replay-cli.js', 'inspect-cli.js']) {
    await run(nodePath, [join(packageRoot, 'dist', entry), '--help'], temporary, environment)
  }

  const executable = (name: string) => join(installRoot, 'node_modules/.bin', process.platform === 'win32' ? `${name}.cmd` : name)
  if (process.platform !== 'win32') {
    for (const name of ['cdp-scavenge', 'cdp-query', 'cdp-replay', 'cdp-inspect']) {
      const path = executable(name)
      const mode = (await lstat(path)).mode
      if ((mode & 0o111) === 0) {
        throw new Error(`Packed executable was not executable: ${name}`)
      }
    }
  }
  await run(executable('cdp-scavenge'), ['--help'], temporary, environment)
  await run(executable('cdp-scavenge'), ['query', '--help'], temporary, environment)
  await run(executable('cdp-scavenge'), ['replay', '--help'], temporary, environment)
  await run(executable('cdp-query'), ['--help'], temporary, environment)
  await run(executable('cdp-replay'), ['--help'], temporary, environment)
  await run(executable('cdp-inspect'), ['--help'], temporary, environment)

  const capture = join(temporary, 'capture')
  await Promise.all([
    mkdir(join(capture, 'agent'), { recursive: true }),
    mkdir(join(capture, 'network'), { recursive: true }),
  ])
  await writeFile(join(capture, 'agent/index.json'), `${JSON.stringify({
    schemaVersion: 2,
    requestedUrl: 'https://example.com/?token=secret',
    generatedAt: '2026-01-01T00:00:00.000Z',
  })}\n`)
  await writeFile(join(capture, 'agent/requests.jsonl'), `${JSON.stringify({
    hopId: 'hop-1', method: 'GET', url: 'https://example.com/api?token=secret', status: 200,
  })}\n`)
  await writeFile(join(capture, 'network/exchanges.jsonl'), `${JSON.stringify({
    hopId: 'hop-1', method: 'GET', url: 'https://example.com/api?token=secret',
    requestHeaders: { Authorization: 'Bearer secret' }, requestBody: { status: 'none' },
  })}\n`)

  const dispatcherQuery = JSON.parse(await run(executable('cdp-scavenge'), ['query', capture, 'requests'], temporary, environment))
  if (dispatcherQuery.rows?.length !== 1 || JSON.stringify(dispatcherQuery).includes('secret')) {
    throw new Error('Packed cdp-scavenge query dispatcher returned invalid or unredacted output')
  }
  const standaloneQuery = JSON.parse(await run(executable('cdp-query'), [capture, 'summary'], temporary, environment))
  if (standaloneQuery.schemaVersion !== 2 || JSON.stringify(standaloneQuery).includes('secret')) {
    throw new Error('Packed cdp-query returned invalid or unredacted output')
  }
  const dispatcherReplay = JSON.parse(await run(executable('cdp-scavenge'), ['replay', capture, 'hop-1'], temporary, environment))
  const standaloneReplay = JSON.parse(await run(executable('cdp-replay'), [capture, 'hop-1'], temporary, environment))
  for (const replay of [dispatcherReplay, standaloneReplay]) {
    if (replay.hopId !== 'hop-1' || replay.notice?.startsWith('Dry run') !== true || JSON.stringify(replay).includes('secret')) {
      throw new Error('Packed replay command returned invalid, non-dry-run, or unredacted output')
    }
  }
  await run('npm', ['exec', '--yes', `--package=${tarball}`, '--', 'cdp-scavenge', '--help'], temporary, environment)
  process.stdout.write('Packaged Node/npx CLI smoke test passed.\n')
} finally {
  await rm(temporary, { recursive: true, force: true })
}
