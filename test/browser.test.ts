import { describe, expect, test } from 'bun:test'
import {
  browserCandidates,
  normalizeCdpEndpoint,
  parseDevToolsActivePort,
} from '../src/browser'

describe('browser connection helpers', () => {
  test('puts Helium macOS application path first', () => {
    expect(browserCandidates('Helium', 'darwin')[0]).toBe(
      '/Applications/Helium.app/Contents/MacOS/Helium',
    )
  })

  test('parses Chromium DevToolsActivePort file', () => {
    expect(parseDevToolsActivePort('43123\n/devtools/browser/abc\n')).toEqual({
      port: 43123,
      path: '/devtools/browser/abc',
    })
  })

  test('normalizes a bare port', () => {
    expect(normalizeCdpEndpoint('9222')).toEqual({ host: '127.0.0.1', port: 9222 })
  })

  test('normalizes HTTP endpoint', () => {
    expect(normalizeCdpEndpoint('http://localhost:9333')).toEqual({ host: 'localhost', port: 9333 })
  })
})
