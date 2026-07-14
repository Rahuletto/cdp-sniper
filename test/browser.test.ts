import { describe, expect, test } from 'bun:test'
import {
  browserCandidates,
  defaultProfileCandidates,
  parseDevToolsActivePort,
} from '../src/browser'

describe('browser executable candidates', () => {
  test('defaults to Chrome', () => {
    expect(browserCandidates(undefined, 'linux', {})).toContain('google-chrome')
  })

  test('finds system and user Chrome apps on macOS', () => {
    expect(browserCandidates('Chrome', 'darwin', { HOME: '/Users/tester' })).toEqual([
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Users/tester/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      'google-chrome',
      'chrome',
    ])
  })

  test('finds common Chrome installs on Linux', () => {
    expect(browserCandidates('Chrome', 'linux', { HOME: '/home/tester' })).toEqual([
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/google-chrome',
      'google-chrome',
      'chrome',
    ])
  })

  test('expands machine-wide and per-user Chrome paths on Windows', () => {
    const candidates = browserCandidates('Chrome', 'win32', {
      PROGRAMFILES: 'C:\\Program Files',
      'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    })
    expect(candidates).toEqual([
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Users\\tester\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
      'google-chrome',
      'chrome',
    ])
  })

  test('omits Windows paths backed by missing environment variables', () => {
    expect(browserCandidates('Chrome', 'win32', {})).toEqual(['google-chrome', 'chrome'])
  })

  test('uses command candidates on an unknown platform', () => {
    expect(browserCandidates('Chrome', 'aix', {})).toEqual(['google-chrome', 'chrome'])
  })

  test.each([
    ['Chromium', '/Users/tester/Applications/Chromium.app/Contents/MacOS/Chromium'],
    ['Brave', '/Users/tester/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
    ['Edge', '/Users/tester/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  ])('finds user-installed %s on macOS', (app, expected) => {
    expect(browserCandidates(app, 'darwin', { HOME: '/Users/tester' })).toContain(expected)
  })

  test.each([
    ['Brave', 'C:\\Users\\tester\\AppData\\Local\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'],
    ['Edge', 'C:\\Users\\tester\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe'],
  ])('finds per-user %s on Windows', (app, expected) => {
    expect(browserCandidates(app, 'win32', {
      PROGRAMFILES: 'C:\\Program Files',
      'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    })).toContain(expected)
  })
})

describe('browser profile candidates', () => {
  test('uses Chrome profile on macOS', () => {
    expect(defaultProfileCandidates('Chrome', 'darwin', { HOME: '/Users/tester' })).toEqual([
      '/Users/tester/Library/Application Support/Google/Chrome',
    ])
  })

  test('uses Chrome profile on Linux', () => {
    expect(defaultProfileCandidates('Chrome', 'linux', { HOME: '/home/tester' })).toEqual([
      '/home/tester/.config/google-chrome',
    ])
  })

  test('uses Windows path semantics for Chrome profile', () => {
    expect(defaultProfileCandidates('Chrome', 'win32', {
      LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    })).toEqual(['C:\\Users\\tester\\AppData\\Local\\Google\\Chrome\\User Data'])
  })

  test('returns no profile when required environment is unavailable', () => {
    expect(defaultProfileCandidates('Chrome', 'win32', {})).toEqual([])
  })
})

test('parses DevToolsActivePort', () => {
  expect(parseDevToolsActivePort('43123\n/devtools/browser/abc\n')).toEqual({
    port: 43123,
    path: '/devtools/browser/abc',
  })
})
