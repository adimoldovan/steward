import { describe, expect, it } from 'vitest'
import { nameStyle } from '../../../src/shared/status.ts'

describe('nameStyle', () => {
  it('is attention when the id needs attention, overriding running', () => {
    expect(nameStyle('a', new Set(['a']), new Set(['a']))).toBe('attention')
  })

  it('is running when the id is running but does not need attention', () => {
    expect(nameStyle('a', new Set(['a']), new Set())).toBe('running')
  })

  it('is idle when the id is neither running nor needing attention', () => {
    expect(nameStyle('a', new Set(), new Set())).toBe('idle')
  })
})
