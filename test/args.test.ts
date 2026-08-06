import { describe, expect, test } from 'bun:test'
import { parseArgs } from '../src/args'

describe('browser selection', () => {
  test('defaults launch mode to Chrome', () => {
    expect(parseArgs(['https://example.com'])).toMatchObject({
      url: 'https://example.com/',
      app: 'Chrome',
    })
  })

  test('preserves an explicit app', () => {
    expect(parseArgs(['https://example.com', '--app=Helium']).app).toBe('Helium')
  })

  test('does not select Chrome when attaching to CDP', () => {
    const options = parseArgs(['https://example.com', '--cdp=9222'])
    expect(options.app).toBeUndefined()
  })

  test('does not select Chrome for an explicit executable', () => {
    const options = parseArgs(['https://example.com', '--app-path=./chrome'])
    expect(options.app).toBeUndefined()
  })

  test('keeps heavy snapshots and active source-map requests opt-in', () => {
    expect(parseArgs(['https://example.com'])).toMatchObject({
      snapshots: false,
      fetchSourceMaps: false,
    })
    expect(parseArgs(['https://example.com', '--snapshots', '--fetch-source-maps'])).toMatchObject({
      snapshots: true,
      fetchSourceMaps: true,
    })
  })
})
