import { describe, expect, it } from 'vitest'
import { fizzyBoardShowCommand, parseFizzyBoardURL } from '../../../src/shared/fizzyBoardURL.ts'
import { singleQuoted } from '../../../src/shared/shellQuoting.ts'

/** Port of `FizzyBoardURLTests` — the ported input/output table. */

describe('fizzyBoardShowCommand', () => {
  it('is the exact command line', () => {
    expect(fizzyBoardShowCommand('03g8w4j236qfpaqrgv1esriwt')).toBe("fizzy board show '03g8w4j236qfpaqrgv1esriwt'")
  })

  it('passes the board id through singleQuoted', () => {
    expect(fizzyBoardShowCommand("a'b")).toBe(`fizzy board show ${singleQuoted("a'b")}`)
  })
})

describe('parseFizzyBoardURL', () => {
  it('parses the URL from a success envelope', () => {
    const stdout = JSON.stringify({ success: true, data: { id: 'x', name: 'Steward', url: 'https://app.fizzy.do/6186238/boards/03gfd' } })
    expect(parseFizzyBoardURL(stdout)).toBe('https://app.fizzy.do/6186238/boards/03gfd')
  })

  // These carry a valid `data.url`, so only the `success` check can be the thing rejecting them.
  it('returns null for success:false even when data holds a valid url', () => {
    const stdout = JSON.stringify({ success: false, error: { message: 'Not Found' }, data: { url: 'https://app.fizzy.do/1/boards/x' } })
    expect(parseFizzyBoardURL(stdout)).toBeNull()
  })

  it('returns null for an object with no success key even when data holds a valid url', () => {
    const stdout = JSON.stringify({ foo: 1, data: { url: 'https://app.fizzy.do/1/boards/x' } })
    expect(parseFizzyBoardURL(stdout)).toBeNull()
  })

  it.each([
    ['data is a non-object (string)', JSON.stringify({ success: true, data: 'not an object' })],
    ['data is null', JSON.stringify({ success: true, data: null })],
    ['url is an empty string', JSON.stringify({ success: true, data: { url: '' } })],
    ['the url key is missing, even on success: true', JSON.stringify({ success: true, data: { id: 'abc', name: 'Steward' } })],
    ['the output is not JSON', 'not json at all'],
  ])('returns null when %s', (_name, stdout) => {
    expect(parseFizzyBoardURL(stdout)).toBeNull()
  })

  it('decodes through rc-file chatter preceding the envelope (two-step lenient parse)', () => {
    const stdout = `Last login: Mon Sep 15 10:00:00 on ttys000\n${JSON.stringify({ success: true, data: { url: 'https://app.fizzy.do/1/boards/x' } })}`
    expect(parseFizzyBoardURL(stdout)).toBe('https://app.fizzy.do/1/boards/x')
  })

  it('a garbage error key on an otherwise-good success envelope never sinks the parsed url', () => {
    const stdout = JSON.stringify({ success: true, data: { url: 'https://app.fizzy.do/1/boards/x' }, error: 'heads up' })
    expect(parseFizzyBoardURL(stdout)).toBe('https://app.fizzy.do/1/boards/x')
  })
})
