import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeReplay, printableReplayPlan, replayHeaders, type ReplayPlan } from '../src/replay'

describe('request replay', () => {
  test('dry-run output never includes captured header values', () => {
    const plan: ReplayPlan = {
      hopId: 'session:request:0',
      url: 'https://example.com/api/update?token=query-secret',
      method: 'POST',
      headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
      sensitiveHeaderNames: ['Authorization'],
      requestBody: { status: 'complete', source: 'request-event', path: 'network/request-bodies/hash.json', bytes: 2 },
    }
    const output = JSON.stringify(printableReplayPlan(plan))
    expect(output).not.toContain('Bearer secret')
    expect(output).not.toContain('query-secret')
    expect(output).toContain('token')
    expect(output).toContain('Authorization')
    expect(output).toContain('Dry run only')
  })

  test('execution requires side-effect acknowledgement before sending anything', async () => {
    const plan: ReplayPlan = {
      hopId: 'session:request:0',
      url: 'https://example.com/api/update',
      method: 'POST',
      headers: {},
      sensitiveHeaderNames: [],
      requestBody: { status: 'none' },
    }
    await expect(executeReplay('/unused', plan, {
      allowOrigin: 'https://example.com',
      includeCredentials: false,
      acknowledgeSideEffects: false,
    })).rejects.toThrow('requires --acknowledge-side-effects')
  })

  test('credential-free replay uses a conservative header allowlist', () => {
    const plan: ReplayPlan = {
      hopId: 'session:request:0',
      url: 'https://example.com/api',
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-CSRF-Token': 'secret',
        'X-Custom-Session': 'secret',
        Authorization: 'Bearer secret',
      },
      sensitiveHeaderNames: [],
      requestBody: { status: 'none' },
    }
    expect([...replayHeaders(plan, false).keys()].sort()).toEqual(['accept', 'content-type'])
    expect([...replayHeaders(plan, true).keys()].sort()).toEqual([
      'accept', 'authorization', 'content-type', 'x-csrf-token', 'x-custom-session',
    ])
  })

  test('rejects a symlinked request-body directory before sending', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cdp-replay-test-'))
    const outside = await mkdtemp(join(tmpdir(), 'cdp-replay-outside-'))
    try {
      await mkdir(join(root, 'network'))
      await symlink(outside, join(root, 'network/request-bodies'))
      const name = `${'0'.repeat(64)}.bin`
      await writeFile(join(outside, name), 'data')
      const plan: ReplayPlan = {
        hopId: 'session:request:0',
        url: 'https://example.com/api',
        method: 'POST',
        headers: {},
        sensitiveHeaderNames: [],
        requestBody: { status: 'complete', source: 'request-event', path: `network/request-bodies/${name}`, bytes: 4 },
      }
      await expect(executeReplay(root, plan, {
        allowOrigin: 'https://example.com',
        includeCredentials: false,
        acknowledgeSideEffects: true,
      })).rejects.toThrow('must not be symlinks')
    } finally {
      await Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })])
    }
  })
})
