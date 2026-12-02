import { describe, expect, it } from 'vitest'
import { neighbor } from '../../../src/shared/navigation.ts'

describe('neighbor', () => {
  const rows = ['a', 'b', 'c']

  it.each([
    ['steps from the middle', 'b', rows, 'c', 'a'],
    ['wraps at the end', 'c', rows, 'a', 'b'],
    ['wraps at the start', 'a', rows, 'b', 'c'],
    ['enters from the near end with nothing selected', null, rows, 'a', 'c'],
    ['enters from the near end when the selection no longer resolves', 'gone', rows, 'a', 'c'],
    ['has no neighbor in an empty list', 'a', [], null, null],
    ['has no neighbor for the only row, already selected', 'a', ['a'], null, null],
  ] as const)('%s', (_name, selection, ids, next, previous) => {
    expect(neighbor(selection, ids, 'next')).toBe(next)
    expect(neighbor(selection, ids, 'previous')).toBe(previous)
  })
})
