import { describe, expect, it } from 'vitest'
import { neighbor } from '../../../src/shared/navigation.ts'

describe('neighbor', () => {
  const rows = ['a', 'b', 'c']

  it('steps to the next and previous row', () => {
    expect(neighbor('b', rows, 'next')).toBe('c')
    expect(neighbor('b', rows, 'previous')).toBe('a')
  })

  it('wraps at both ends', () => {
    expect(neighbor('c', rows, 'next')).toBe('a')
    expect(neighbor('a', rows, 'previous')).toBe('c')
  })

  it('enters the list from the near end when nothing is selected', () => {
    expect(neighbor(null, rows, 'next')).toBe('a')
    expect(neighbor(null, rows, 'previous')).toBe('c')
  })

  it('enters the list from the near end when the selection no longer resolves', () => {
    expect(neighbor('gone', rows, 'next')).toBe('a')
    expect(neighbor('gone', rows, 'previous')).toBe('c')
  })

  it('has no neighbor for an empty list', () => {
    expect(neighbor(null, [], 'next')).toBeNull()
    expect(neighbor('a', [], 'previous')).toBeNull()
  })

  it('has no neighbor for the only row when it is already selected', () => {
    expect(neighbor('a', ['a'], 'next')).toBeNull()
    expect(neighbor('a', ['a'], 'previous')).toBeNull()
  })

  it('reaches the single row when nothing is selected', () => {
    expect(neighbor(null, ['a'], 'next')).toBe('a')
    expect(neighbor(null, ['a'], 'previous')).toBe('a')
  })
})
