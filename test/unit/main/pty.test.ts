import { describe, expect, it } from 'vitest'
import { binaryBytes, OutputBuffer } from '../../../src/main/pty.ts'

const CAP_BYTES = 256 * 1024

describe('OutputBuffer', () => {
  it('reads empty before any append', () => {
    expect(new OutputBuffer().read()).toBe('')
  })

  it('keeps everything under the cap', () => {
    const buffer = new OutputBuffer()
    buffer.append('hello ')
    buffer.append('world')
    expect(buffer.read()).toBe('hello world')
  })

  it('keeps content exactly at the cap', () => {
    const content = 'x'.repeat(CAP_BYTES)
    const buffer = new OutputBuffer()
    buffer.append(content)
    expect(buffer.read()).toBe(content)
  })

  it('drops the oldest content once over the cap', () => {
    const buffer = new OutputBuffer()
    buffer.append('HEAD')
    buffer.append('x'.repeat(CAP_BYTES))
    const result = buffer.read()
    expect(result).not.toContain('HEAD')
    expect(Buffer.byteLength(result, 'utf8')).toBeLessThanOrEqual(CAP_BYTES)
    expect(result).toBe('x'.repeat(CAP_BYTES))
  })

  it('does not split a multi-byte character straddling the trim point', () => {
    const emoji = String.fromCodePoint(0x1f600) // 4 UTF-8 bytes, 2 UTF-16 code units
    const buffer = new OutputBuffer()
    buffer.append(emoji + 'a'.repeat(CAP_BYTES - 2))
    const result = buffer.read()
    expect(Buffer.byteLength(result, 'utf8')).toBeLessThanOrEqual(CAP_BYTES)
    expect(result).not.toContain('�')
    expect(result).toBe('a'.repeat(CAP_BYTES - 2))
  })

  // The cut is always `length - CAP` from the front, so the content after the escape sequence is
  // what places it: `CAP - 12` trailing characters put it two bytes into `ESC[1;31m`.
  it('starts the replay at the next escape sequence rather than inside the one it cut', () => {
    const buffer = new OutputBuffer()
    const tail = 'y'.repeat(CAP_BYTES - 12)
    buffer.append(`\u001b[1;31mred\u001b[0m${tail}`)
    expect(buffer.read()).toBe(`\u001b[0m${tail}`)
  })

  it('resumes after the next newline when that comes first', () => {
    const buffer = new OutputBuffer()
    const tail = 'y'.repeat(CAP_BYTES - 6)
    buffer.append(`abc\ndef${tail}`)
    expect(buffer.read()).toBe(`def${tail}`)
  })

  it('keeps exactly the newest bytes across many appends of multi-byte text', () => {
    const buffer = new OutputBuffer()
    buffer.append('HEAD')
    const chunk = 'é'.repeat(1000)
    for (let index = 0; index < 200; index += 1) buffer.append(chunk)
    const result = buffer.read()
    expect(Buffer.byteLength(result, 'utf8')).toBe(CAP_BYTES)
    expect(result).toBe('é'.repeat(CAP_BYTES / 2))
  })

  it('keeps exactly the newest bytes once the chunks are joined', () => {
    const buffer = new OutputBuffer()
    const letters = 'abcdefghijklmnopqrstuvwxyz'
    let all = ''
    for (let index = 0; index < CAP_BYTES + 10_000; index += 1) {
      const letter = letters[index % letters.length]!
      buffer.append(letter)
      all += letter
    }
    expect(buffer.read()).toBe(all.slice(-CAP_BYTES))
  })

  it('stays bounded when appends continue after a read', () => {
    const buffer = new OutputBuffer()
    buffer.append('x'.repeat(CAP_BYTES))
    buffer.read()
    buffer.append('\ntail')
    const result = buffer.read()
    expect(result).toBe('x'.repeat(CAP_BYTES - 5) + '\ntail')
  })

  it('keeps the plain cut when no boundary is within reach of it', () => {
    const buffer = new OutputBuffer()
    const run = 'A'.repeat(10) + 'z'.repeat(5000) + '\n'
    buffer.append(run + 'y'.repeat(CAP_BYTES - 5006))
    expect(buffer.read().startsWith('AAAAA')).toBe(true)
  })
})

describe('binaryBytes', () => {
  it('keeps one byte per char code, where a utf-8 encode would double the high ones', () => {
    // an X10 mouse report for a click at column 96, row 10
    const report = '\u001b[M \u0080*'
    expect([...binaryBytes(report)]).toEqual([27, 91, 77, 32, 128, 42])
    expect(Buffer.byteLength(report, 'utf8')).toBe(7)
  })

  it('leaves an all-ascii payload alone', () => {
    expect(binaryBytes('\u001b[<0;4;11M').toString('utf8')).toBe('\u001b[<0;4;11M')
  })
})
