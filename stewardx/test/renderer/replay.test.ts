import { describe, expect, it } from 'vitest'
import { pendingAfterReplay } from '../../src/renderer/replay.ts'

describe('pendingAfterReplay', () => {
  it('has nothing to add when nothing arrived while the snapshot was in flight', () => {
    expect(pendingAfterReplay('$ ls\r\n', '')).toBe('')
  })

  it('adds everything that arrived after the snapshot was taken', () => {
    expect(pendingAfterReplay('$ ls\r\n', 'file.txt\r\n')).toBe('file.txt\r\n')
  })

  it('drops the part the snapshot already ends with', () => {
    expect(pendingAfterReplay('$ ls\r\nfile', 'file.txt\r\n')).toBe('.txt\r\n')
  })

  it('adds nothing when the snapshot already holds all of it', () => {
    expect(pendingAfterReplay('$ ls\r\nfile.txt\r\n', 'file.txt\r\n')).toBe('')
  })

  it('drops the longest overlap, so a repeated escape sequence is not written twice', () => {
    const buffered = 'x[2J[H'
    expect(pendingAfterReplay(buffered, '[2J[Hready')).toBe('ready')
  })

  it('keeps text that only looks like the snapshot tail in the middle', () => {
    expect(pendingAfterReplay('abcdef', 'xyz')).toBe('xyz')
  })
})
