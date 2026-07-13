import { expect, test } from 'bun:test'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArtifactStore } from '../src/artifact-store'

test('stores duplicate bodies once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cdp-scavenge-'))
  const store = await ArtifactStore.create(root, 'https://example.com')
  const first = await store.writeContent('network/bodies', Buffer.from('same'), '.txt')
  const second = await store.writeContent('network/bodies', Buffer.from('same'), '.txt')
  expect(first).toBe(second)
  expect(await readFile(join(store.root, first), 'utf8')).toBe('same')
})

test('serializes concurrent JSONL appends', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cdp-scavenge-'))
  const store = await ArtifactStore.create(root, 'https://example.com')
  await Promise.all(Array.from({ length: 50 }, (_, index) => store.appendJsonl('events/test.jsonl', { index })))
  const lines = (await readFile(join(store.root, 'events/test.jsonl'), 'utf8')).trim().split('\n')
  expect(lines).toHaveLength(50)
  expect(lines.map((line) => JSON.parse(line).index).sort((a, b) => a - b)).toEqual(
    Array.from({ length: 50 }, (_, index) => index),
  )
})
