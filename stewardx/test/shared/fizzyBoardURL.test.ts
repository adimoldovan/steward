import { describe, expect, it } from 'vitest'
import { fizzyBoardShowCommand, parseFizzyBoardURL } from '../../src/shared/fizzyBoardURL.ts'

/** Port of `FizzyBoardURLTests` — the input/output table of survey §3. */

describe('fizzyBoardShowCommand', () => {
  it('is the exact command line', () => {
    expect(fizzyBoardShowCommand('03g8w4j236qfpaqrgv1esriwt')).toBe("fizzy board show '03g8w4j236qfpaqrgv1esriwt'")
  })

  it('single-quotes the board id, escaping an embedded quote', () => {
    expect(fizzyBoardShowCommand("a'b")).toBe("fizzy board show 'a'\\''b'")
  })
})

describe('parseFizzyBoardURL', () => {
  it('parses the URL from a success envelope', () => {
    const stdout = JSON.stringify({ success: true, data: { id: 'x', name: 'Steward', url: 'https://app.fizzy.do/6186238/boards/03gfd' } })
    expect(parseFizzyBoardURL(stdout)).toBe('https://app.fizzy.do/6186238/boards/03gfd')
  })

  it('returns null for an error envelope (success: false)', () => {
    const stdout = JSON.stringify({ success: false, error: { code: 'not_found', message: 'Not Found' } })
    expect(parseFizzyBoardURL(stdout)).toBeNull()
  })

  // F1: a fixture with no usable `data` lets the data-shape guard catch a deleted `success` guard
  // too, proving nothing about the `success` guard on its own — these carry a valid `data.url` so
  // only the `success` check can be the thing rejecting them.
  it('F1: returns null for success:false even when data holds a valid url', () => {
    const stdout = JSON.stringify({ success: false, error: { message: 'Not Found' }, data: { url: 'https://app.fizzy.do/1/boards/x' } })
    expect(parseFizzyBoardURL(stdout)).toBeNull()
  })

  it('F1: returns null for an object with no success key even when data holds a valid url', () => {
    const stdout = JSON.stringify({ foo: 1, data: { url: 'https://app.fizzy.do/1/boards/x' } })
    expect(parseFizzyBoardURL(stdout)).toBeNull()
  })

  it('F1: returns null when data is a non-object (string)', () => {
    const stdout = JSON.stringify({ success: true, data: 'not an object' })
    expect(parseFizzyBoardURL(stdout)).toBeNull()
  })

  it('F1: returns null when data is null', () => {
    const stdout = JSON.stringify({ success: true, data: null })
    expect(parseFizzyBoardURL(stdout)).toBeNull()
  })

  it('F4: returns null when url is an empty string', () => {
    const stdout = JSON.stringify({ success: true, data: { url: '' } })
    expect(parseFizzyBoardURL(stdout)).toBeNull()
  })

  it('F3: decodes through rc-file chatter preceding the envelope (two-step lenient parse)', () => {
    const stdout = `Last login: Mon Sep 15 10:00:00 on ttys000\n${JSON.stringify({ success: true, data: { url: 'https://app.fizzy.do/1/boards/x' } })}`
    expect(parseFizzyBoardURL(stdout)).toBe('https://app.fizzy.do/1/boards/x')
  })

  it('returns null for malformed output: non-JSON', () => {
    expect(parseFizzyBoardURL('not json at all')).toBeNull()
  })

  it('returns null for malformed output: empty string', () => {
    expect(parseFizzyBoardURL('')).toBeNull()
  })

  it('returns null when the url key is missing, even on success: true (whole-envelope collapse, not "success with nil url")', () => {
    const stdout = JSON.stringify({ success: true, data: { id: 'abc', name: 'Steward' } })
    expect(parseFizzyBoardURL(stdout)).toBeNull()
  })

  it('a garbage error key on an otherwise-good success envelope never sinks the parsed url', () => {
    const stdout = JSON.stringify({ success: true, data: { url: 'https://app.fizzy.do/1/boards/x' }, error: 'heads up' })
    expect(parseFizzyBoardURL(stdout)).toBe('https://app.fizzy.do/1/boards/x')
  })

  it('returns null for an object with no success key at all', () => {
    expect(parseFizzyBoardURL(JSON.stringify({ foo: 1 }))).toBeNull()
  })
})
