import { describe, expect, test } from 'bun:test'
import { normalizeAction } from '../src/action-capture'

describe('action capture', () => {
  test('retains only metadata for changed values', () => {
    expect(normalizeAction({
      type: 'change',
      url: 'https://example.com/search?email=person@example.com#private',
      selectors: ['[data-testid="email"]'],
      value: { redacted: true, kind: 'email', length: 17, raw: 'person@example.com' },
    })).toEqual({
      type: 'change',
      url: 'https://example.com/search',
      queryParameters: ['email'],
      selectors: ['[data-testid="email"]'],
      value: { redacted: true, kind: 'email', length: 17 },
    })
  })

  test('rejects printable keys and selectors likely to contain private values', () => {
    expect(normalizeAction({ type: 'keyDown', key: 'a' })).toBeUndefined()
    expect(normalizeAction({
      type: 'click',
      selectors: ['[data-user="person@example.com"]', '#safe-button'],
    })).toEqual({ type: 'click', selectors: ['#safe-button'] })
  })
})
