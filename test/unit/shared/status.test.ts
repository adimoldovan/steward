import { describe, expect, it } from 'vitest'
import { nameStyle } from '../../../src/shared/status.ts'

describe('nameStyle', () => {
  it.each([
    [[], [], [], 'idle'],
    [['a'], [], [], 'running'],
    [['a'], [], ['a'], 'done'],
    [['a'], ['a'], [], 'attention'],
    [['a'], ['a'], ['a'], 'attention'],
  ] as const)('running %j, attention %j, done %j is %s', (running, attention, done, expected) => {
    expect(nameStyle('a', new Set(running), new Set(attention), new Set(done))).toBe(expected)
  })
})
