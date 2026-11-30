import { describe, expect, it } from 'vitest'
import { copyText, displayName, isWithin, relativeTo } from '../../../src/shared/filePath.ts'

describe('relativeTo', () => {
  it.each([
    ['resolves a nested file', '/Users/me/project/src/app/main.ts', '/Users/me/project', 'src/app/main.ts'],
    ['is null for the root itself', '/Users/me/project', '/Users/me/project', null],
    ['ignores a trailing slash on the root', '/Users/me/project/src/file.txt', '/Users/me/project/', 'src/file.txt'],
    ['resolves .. segments', '/Users/me/project/tmp/../src/file.txt', '/Users/me/project', 'src/file.txt'],
    ['is null for a string-prefix sibling', '/Users/me/code/project-x/file.txt', '/Users/me/code/proj', null],
    ['is null for a relative path', 'Users/me/f.txt', '/Users/me', null],
    ['is null for a relative root', '/Users/me/f.txt', 'Users/me', null],
  ])('%s', (_name, path, root, expected) => {
    expect(relativeTo(path, root)).toBe(expected)
  })
})

describe('isWithin', () => {
  it.each([
    ['is true for a descendant', '/Users/me/project/src/file.txt', '/Users/me/project', true],
    ['is true for the root itself', '/Users/me/project', '/Users/me/project', true],
    ['is false for a string-prefix sibling', '/Users/me/project-x/file.txt', '/Users/me/project', false],
    ['is false for a relative path', 'Users/me/f.txt', '/Users/me', false],
    ['is false for a relative root', '/Users/me/f.txt', 'Users/me', false],
  ])('%s', (_name, path, root, expected) => {
    expect(isWithin(path, root)).toBe(expected)
  })
})

describe('displayName', () => {
  it.each([
    ['is the last path component', '/Users/me/project/src/file.txt', 'file.txt'],
    ['ignores a trailing slash', '/Users/me/project/src/', 'src'],
    ['is / for the filesystem root', '/', '/'],
  ])('%s', (_name, path, expected) => {
    expect(displayName(path)).toBe(expected)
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
})
