import { describe, expect, it } from 'vitest'
import { OutputBuffer } from '../../src/main/pty.ts'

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
})
