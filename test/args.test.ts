import { describe, expect, test } from 'bun:test'
import { parseArgs } from '../src/args'

describe('parseArgs', () => {
  test('parses Helium launch mode', () => {
    expect(parseArgs(['https://example.com', '--app=Helium', '--duration=12'])).toMatchObject({
      url: 'https://example.com/',
      app: 'Helium',
      durationMs: 12_000,
      trace: true,
    })
  })

  test('parses split-value flags', () => {
    expect(parseArgs(['https://example.com', '--cdp', '9222', '--out', './loot'])).toMatchObject({
      cdp: '9222',
      out: './loot',
    })
  })

  test('rejects launch and attach together', () => {
    expect(() =>
      parseArgs(['https://example.com', '--app=Helium', '--cdp=http://localhost:9222']),
    ).toThrow('Choose either --cdp or browser launch options')
  })

  test('rejects unknown flags', () => {
    expect(() => parseArgs(['https://example.com', '--wat'])).toThrow('Unknown option: --wat')
  })
})
