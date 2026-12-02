import { describe, expect, it } from 'vitest'
import { isCommitHash, parseGitLog } from '../../../src/shared/gitLog.ts'

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

describe('parseGitLog', () => {
  it('parses two records', () => {
    const out =
      'a'.repeat(40) + '\x1fAda\x1f2026-10-01T10:00:00+02:00\x1ftag: v1.2.0, tag: latest\x1fFix it\n\nBody line\n\0' +
      'b'.repeat(40) + '\x1fBo\x1f2026-09-30T09:00:00Z\x1f\x1fFirst\n\0'
    const commits = parseGitLog(bytes(out))
    expect(commits).toHaveLength(2)
    expect(commits[0]).toEqual({
      hash: 'a'.repeat(40),
      subject: 'Fix it',
      message: 'Fix it\n\nBody line',
      author: 'Ada',
      date: '2026-10-01T10:00:00+02:00',
      tags: ['v1.2.0', 'latest'],
    })
    expect(commits[1]?.subject).toBe('First')
    expect(commits[1]?.tags).toEqual([])
  })

  it('a message containing record and field separators stays one commit', () => {
    const message = 'Sneaky\x1e' + 'd'.repeat(40) + '\x1fEve\x1f2026-01-01T00:00:00Z\x1ffake'
    const commits = parseGitLog(bytes('c'.repeat(40) + '\x1fX\x1f2026-10-01T10:00:00Z\x1f\x1f' + message + '\n\0'))
    expect(commits).toHaveLength(1)
    expect(commits[0]?.message).toBe(message)
  })

  it('keeps tags only, not markers such as grafted', () => {
    const [c] = parseGitLog(bytes('c'.repeat(40) + '\x1fX\x1f2026-10-01T10:00:00Z\x1fgrafted, tag: v1\x1fS\n\0'))
    expect(c?.tags).toEqual(['v1'])
  })
})

describe('isCommitHash', () => {
  it.each<[unknown, boolean]>([
    ['a'.repeat(40), true],
    ['0'.repeat(64), true],
    ...['HEAD', 'abc', '--output=/tmp/x', 'A'.repeat(40), 42, null].map((value): [unknown, boolean] => [value, false]),
  ])('%s → %s', (value, expected) => {
    expect(isCommitHash(value)).toBe(expected)
  })
})
