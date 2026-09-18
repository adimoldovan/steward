import { describe, expect, it } from 'vitest'
import { copyText, displayName, isWithin, relativeTo } from '../../../src/shared/filePath.ts'

describe('relativeTo', () => {
  it('resolves a nested file', () => {
    expect(relativeTo('/Users/me/project/src/app/main.ts', '/Users/me/project')).toBe(
      'src/app/main.ts',
    )
  })

  it('resolves a top-level entry', () => {
    expect(relativeTo('/Users/me/project/README.md', '/Users/me/project')).toBe('README.md')
  })

  it('resolves a directory', () => {
    expect(relativeTo('/Users/me/project/src', '/Users/me/project')).toBe('src')
  })

  it('is null for the root itself', () => {
    expect(relativeTo('/Users/me/project', '/Users/me/project')).toBeNull()
  })

  it('is null for a sibling outside the root', () => {
    expect(relativeTo('/Users/me/other/file.txt', '/Users/me/project')).toBeNull()
  })

  it('ignores a trailing slash on the root', () => {
    expect(relativeTo('/Users/me/project/src/file.txt', '/Users/me/project/')).toBe(
      'src/file.txt',
    )
  })

  it('resolves .. segments', () => {
    expect(relativeTo('/Users/me/project/tmp/../src/file.txt', '/Users/me/project')).toBe(
      'src/file.txt',
    )
  })

  it('handles the filesystem root', () => {
    expect(relativeTo('/Users/me', '/')).toBe('Users/me')
  })

  it('is null for a string-prefix sibling', () => {
    expect(relativeTo('/Users/me/code/project-x/file.txt', '/Users/me/code/proj')).toBeNull()
  })

  it('keeps spaces in names', () => {
    expect(relativeTo('/Users/me/project/my docs/read me.txt', '/Users/me/project')).toBe(
      'my docs/read me.txt',
    )
  })

  it('is null for a relative path', () => {
    expect(relativeTo('Users/me/f.txt', '/Users/me')).toBeNull()
  })

  it('is null for a relative root', () => {
    expect(relativeTo('/Users/me/f.txt', 'Users/me')).toBeNull()
  })
})

describe('isWithin', () => {
  it('is true for a descendant', () => {
    expect(isWithin('/Users/me/project/src/file.txt', '/Users/me/project')).toBe(true)
  })

  it('is true for the root itself', () => {
    expect(isWithin('/Users/me/project', '/Users/me/project')).toBe(true)
  })

  it('is false for a string-prefix sibling', () => {
    expect(isWithin('/Users/me/project-x/file.txt', '/Users/me/project')).toBe(false)
  })

  it('is false for an unrelated path', () => {
    expect(isWithin('/Users/me/other', '/Users/me/project')).toBe(false)
  })

  it('is false for a relative path or root', () => {
    expect(isWithin('Users/me/f.txt', '/Users/me')).toBe(false)
    expect(isWithin('/Users/me/f.txt', 'Users/me')).toBe(false)
  })
})

describe('displayName', () => {
  it('is the last path component', () => {
    expect(displayName('/Users/me/project/src/file.txt')).toBe('file.txt')
  })

  it('ignores a trailing slash', () => {
    expect(displayName('/Users/me/project/src/')).toBe('src')
  })

  it('is / for the filesystem root', () => {
    expect(displayName('/')).toBe('/')
  })
})

describe('copyText', () => {
  it('is the relative path by default', () => {
    expect(copyText('/Users/me/project/src/file.txt', '/Users/me/project', false)).toBe(
      'src/file.txt',
    )
  })

  it('is the raw path when absolute is requested', () => {
    expect(copyText('/Users/me/project/src/file.txt', '/Users/me/project', true)).toBe(
      '/Users/me/project/src/file.txt',
    )
  })

  it('falls back to the absolute path when outside the root', () => {
    expect(copyText('/Users/me/other/file.txt', '/Users/me/project', false)).toBe(
      '/Users/me/other/file.txt',
    )
  })

  it('falls back to the absolute path for the root itself', () => {
    expect(copyText('/Users/me/project', '/Users/me/project', false)).toBe('/Users/me/project')
  })

  it('is the raw path for a directory when absolute is requested', () => {
    expect(copyText('/Users/me/project/src', '/Users/me/project', true)).toBe(
      '/Users/me/project/src',
    )
  })
})
