import { describe, expect, it } from 'vitest'
import { nameStyle } from '../../../src/shared/status.ts'

describe('nameStyle', () => {
  it('is attention when the id needs attention, overriding running', () => {
    expect(nameStyle('a', new Set(['a']), new Set(['a']), new Set())).toBe('attention')
  })

  it('is running when the id is running but does not need attention', () => {
    expect(nameStyle('a', new Set(['a']), new Set(), new Set())).toBe('running')
  })

  it('is done when the id is done, overriding running', () => {
    expect(nameStyle('a', new Set(['a']), new Set(), new Set(['a']))).toBe('done')
  })

  it('is attention when the id is both attention and done', () => {
    expect(nameStyle('a', new Set(['a']), new Set(['a']), new Set(['a']))).toBe('attention')
  })

  it('is idle when the id is neither running nor needing attention', () => {
    expect(nameStyle('a', new Set(), new Set(), new Set())).toBe('idle')
  })
})
