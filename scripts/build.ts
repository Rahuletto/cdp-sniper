import { chmod, rm } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const outdir = resolve(root, 'dist')
await rm(outdir, { recursive: true, force: true })

const result = await Bun.build({
  entrypoints: [
    resolve(root, 'src/cli.ts'),
    resolve(root, 'src/query-cli.ts'),
    resolve(root, 'src/replay-cli.ts'),
    resolve(root, 'src/inspect-cli.ts'),
  ],
  outdir,
  target: 'node',
  format: 'esm',
  external: ['chrome-remote-interface'],
  sourcemap: 'external',
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

await Promise.all(['cli.js', 'query-cli.js', 'replay-cli.js', 'inspect-cli.js'].map((file) => chmod(resolve(outdir, file), 0o755)))
