import { describe, expect, it } from 'vitest'
import { isValid as isValidWorktreeName } from '../../../src/shared/worktreeName.ts'
import { deriveLinearWorktreeName } from '../../../src/shared/linearWorktreeName.ts'

/** Port of `LinearWorktreeNameTests` (survey §7, §11). */

describe('deriveLinearWorktreeName', () => {
  it.each([
    ['adi/eng-123-fix-login-bug', 'ENG-123', 'eng-123-fix-login-bug'],
    ['eng-123-fix', 'ENG-123', 'eng-123-fix'],
    ['a/b/eng-5-thing', 'ENG-5', 'eng-5-thing'],
    [null, 'ENG-123', 'eng-123'],
    ['', 'ENG-123', 'eng-123'],
    ['user/with space', 'ENG-9', 'eng-9'],
  ])('branchName=%s identifier=%s -> %s', (branchName, identifier, expected) => {
    expect(deriveLinearWorktreeName(branchName, identifier)).toBe(expected)
  })

  it('takes the whole string as the last segment when there is no slash at all', () => {
    expect(deriveLinearWorktreeName('eng-123-fix', 'ENG-123')).toBe('eng-123-fix')
  })

  it('falls back when the suggested segment is not a valid worktree name for a reason other than a slash', () => {
    expect(deriveLinearWorktreeName('user/with space', 'ENG-9')).toBe('eng-9')
  })

  it('drops empty segments from a doubled or trailing slash before taking the last one', () => {
    expect(deriveLinearWorktreeName('a//eng-7-thing/', 'ENG-7')).toBe('eng-7-thing')
  })

  it('every derived name is a valid worktree name', () => {
    const cases: Array<[string | null, string]> = [
      ['adi/eng-123-fix-login-bug', 'ENG-123'],
      ['eng-123-fix', 'ENG-123'],
      ['a/b/eng-5-thing', 'ENG-5'],
      [null, 'ENG-123'],
      ['', 'ENG-123'],
      ['user/with space', 'ENG-9'],
    ]
    for (const [branchName, identifier] of cases) {
      expect(isValidWorktreeName(deriveLinearWorktreeName(branchName, identifier))).toBe(true)
    }
  })
})
