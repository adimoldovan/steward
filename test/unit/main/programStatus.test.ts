import { describe, expect, it } from 'vitest'
import { scanProgramStatus } from '../../../src/main/programStatus.ts'

const BEL = '\u0007'
const ST = '\u001b\\'
const blocked = 'state=blocked:app=claude-code:kind=question:msg=YWJj'

describe('scanProgramStatus', () => {
  it.each([
    ['BEL', `\u001b]7501;${blocked}${BEL}`],
    ['ST', `\u001b]7501;${blocked}${ST}`],
  ])('reads a report ended by %s, split at every byte', (_name, sequence) => {
    for (let at = 0; at <= sequence.length; at += 1) {
      const first = scanProgramStatus('', sequence.slice(0, at))
      const second = scanProgramStatus(first.carry, sequence.slice(at))
      expect([first.state, second.state]).toContain('blocked')
      expect(second.carry).toBe('')
    }
  })

  it('reads the query, split at every byte', () => {
    const sequence = `\u001b]7501;?${BEL}`
    for (let at = 0; at <= sequence.length; at += 1) {
      const first = scanProgramStatus('', sequence.slice(0, at))
      expect(first.queried || scanProgramStatus(first.carry, sequence.slice(at)).queried).toBe(true)
    }
  })

  it('reads a long report split across chunks', () => {
    const payload = `state=blocked:app=claude-code:msg=${'A'.repeat(8_000)}`
    const first = scanProgramStatus('', `\u001b]7501;${payload.slice(0, 4_000)}`)
    expect(scanProgramStatus(first.carry, `${payload.slice(4_000)}${BEL}`).state).toBe('blocked')
  })

  it('drops an unended sequence past the size limit', () => {
    expect(scanProgramStatus('', `\u001b]7501;${'A'.repeat(20_000)}`).carry).toBe('')
  })

  it('leaves nothing to carry after other output', () => {
    expect(scanProgramStatus('', `plain \u001b[31mred\u001b[0m \u001b]0;title${BEL} text`).carry).toBe('')
  })

  it.each([
    ['working', 'working'],
    ['done', 'done'],
    ['idle', 'idle'],
    ['clear', 'idle'],
    ['error', 'idle'],
    ['hovering', 'idle'],
    ['blocked:id=task1', null],
    ['working:app=claude-code:id=task1', null],
    ['clear:id=task1', null],
  ])('reads state=%s as %s', (report, expected) => {
    expect(scanProgramStatus('', `\u001b]7501;state=${report}${BEL}`).state).toBe(expected)
  })

  it('ignores a payload with no state, and other OSC codes', () => {
    expect(scanProgramStatus('', `\u001b]7501;other=1${BEL}\u001b]0;state=blocked${BEL}`).state).toBeNull()
  })
})
