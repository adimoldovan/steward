import { describe, expect, it } from 'vitest'
import {
  addressErrorMessage,
  BROWSER_PARTITION,
  isLoadableURL,
  isValidDefaultURLSetting,
  normalizedURL,
  quotableAddress,
} from '../../../src/shared/browserAddress.ts'

describe('normalizedURL', () => {
  const accepted: ReadonlyArray<readonly [string, string]> = [
    ['http://localhost:3000', 'http://localhost:3000/'],
    ['https://example.com', 'https://example.com/'],
    ['localhost:3000', 'http://localhost:3000/'],
    ['example.com', 'http://example.com/'],
    ['  http://localhost:3000  ', 'http://localhost:3000/'],
    ['example.com/r?u=http://x', 'http://example.com/r?u=http://x'],
    ['127.0.0.1:8080/path', 'http://127.0.0.1:8080/path'],
    ['about:blank', 'about:blank'],
    ['  about:blank ', 'about:blank'],
    ['ABOUT:BLANK', 'about:blank'],
    ['ABOUT:blank', 'about:blank'],
  ]
  for (const [input, output] of accepted) {
    it(`accepts ${JSON.stringify(input)}`, () => {
      expect(normalizedURL(input)).toBe(output)
    })
  }

  it('keeps host and port apart for a bare host:port', () => {
    const url = new URL(normalizedURL('localhost:3000')!)
    expect([url.hostname, url.port]).toEqual(['localhost', '3000'])
  })

  const rejected = [
    '',
    '   ',
    'http://',
    'file:///Users/x/y.txt',
    'file:///x',
    'file://host/x',
    'file://somehost/path',
    'FILE:///etc/hosts',
    'file:/etc/hosts',
    'javascript:alert(1)',
    'data:text/html,hi',
    'mailto:a@b.com',
    'about:config',
    'about:',
    'ftp://example.com',
    'swift optional chaining',
    'x'.repeat(500) + ' y',
  ]
  for (const input of rejected) {
    it(`rejects ${JSON.stringify(input.slice(0, 40))}`, () => {
      expect(normalizedURL(input)).toBeNull()
    })
  }
})

describe('isLoadableURL', () => {
  it('admits only http, https and about:blank', () => {
    expect(isLoadableURL('http://a.test/')).toBe(true)
    expect(isLoadableURL('https://a.test/')).toBe(true)
    expect(isLoadableURL('about:blank')).toBe(true)
    expect(isLoadableURL('ABOUT:BLANK')).toBe(true)
    for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'data:text/html,hi', 'about:config', 'chrome://gpu', '']) {
      expect(isLoadableURL(url), url).toBe(false)
    }
  })

  it('names the one browser partition', () => {
    expect(BROWSER_PARTITION).toBe('persist:stewardx-browser')
  })
})

describe('the Default URL setting', () => {
  it('is valid blank, whitespace-only, or loadable', () => {
    expect(isValidDefaultURLSetting('')).toBe(true)
    expect(isValidDefaultURLSetting('   ')).toBe(true)
    expect(isValidDefaultURLSetting('localhost:3000')).toBe(true)
    expect(isValidDefaultURLSetting('  http://localhost:3000  ')).toBe(true)
    expect(isValidDefaultURLSetting('about:blank')).toBe(true)
  })

  it('is invalid when it will not load', () => {
    expect(isValidDefaultURLSetting('http://')).toBe(false)
    expect(isValidDefaultURLSetting('file:///x')).toBe(false)
    expect(isValidDefaultURLSetting('about:config')).toBe(false)
  })
})

describe('the address message', () => {
  it('collapses interior whitespace', () => {
    expect(addressErrorMessage(' foo bar\n\tbaz ')).toBe('StewardX can’t open “foo bar baz”.')
  })

  it('caps the address at 80 characters', () => {
    expect(quotableAddress('x'.repeat(500) + ' y')).toBe(`${'x'.repeat(80)}…`)
    expect(quotableAddress('x'.repeat(80))).toBe('x'.repeat(80))
  })

  it('is absent for a blank address', () => {
    expect(addressErrorMessage('')).toBeNull()
    expect(addressErrorMessage(' \n\t ')).toBeNull()
  })
})
