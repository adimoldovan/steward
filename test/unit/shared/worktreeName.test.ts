import { describe, expect, it } from 'vitest'
import {
  generate,
  isValid,
  NAMES,
  slug,
  suggestedNameForFileName,
  suggestedNameForPromptText,
} from '../../../src/shared/worktreeName.ts'

describe('isValid', () => {
  it.each([
    'aurora',
    'issue-gh-42',
    'feature.wip',
    'a'.repeat(200),
    // One code point but two UTF-16 units: a `.length` cap would reject it.
    'a'.repeat(199) + '\u{1F600}',
    ...NAMES,
  ])('accepts %s', (name) => {
    expect(isValid(name)).toBe(true)
  })

  it.each([
    '',
    'a'.repeat(201),
    '-leading',
    '.leading',
    '/leading',
    'trailing.',
    'trailing/',
    'name.lock',
    '@',
    'a..b',
    'a//b',
    'a@{b',
    ...[' ', '~', '^', ':', '?', '*', '[', '\\', '/'].map((bad) => `a${bad}b`),
    ...[0x09, 0x1f, 0x7f].map((code) => `a${String.fromCharCode(code)}b`),
  ])('rejects %j', (name) => {
    expect(isValid(name)).toBe(false)
  })
})

describe('slug', () => {
  it.each([
    ['Fix login', 'fix-login'],
    ['Refactor__the  Parser!', 'refactor-the-parser'],
    ['- Fix login -', 'fix-login'],
    ['!!! ???', ''],
    // The 40-character cap lands on the dash from the space, which the trim must then remove.
    ['a'.repeat(39) + ' zzzzzzzzzz', 'a'.repeat(39)],
    ['a'.repeat(100), 'a'.repeat(40)],
  ])('slugs %j as %j', (text, expected) => {
    expect(slug(text)).toBe(expected)
  })

  it('a non-empty slug always satisfies isValid', () => {
    for (const text of ['Fix login', '..dots..', 'weird~name*', 'x'.repeat(300), '000']) {
      expect(isValid(slug(text))).toBe(true)
    }
  })
})

describe('suggestedNameForPromptText', () => {
  it.each([
    ['\n  \nFix login\nand more detail below', 'fix-login'],
    ['Prompt 1\nAdd drag and drop', 'add-drag-and-drop'],
    ['prompt-2\nFix login', 'fix-login'],
    ['prompt\nFix login', 'fix-login'],
    ['Prompt engineering guide', 'prompt-engineering-guide'],
    ['Prompt 3', ''],
    ['   \n\t\n  ', ''],
    ['!!! ???', ''],
  ])('suggests %j as %j', (text, expected) => {
    expect(suggestedNameForPromptText(text)).toBe(expected)
  })
})

describe('suggestedNameForFileName', () => {
  it.each([
    ['Fix Login.md', 'fix-login'],
    ['notes', 'notes'],
    ['v1.2 release notes.markdown', 'v1-2-release-notes'],
    ['prompt.md', ''],
    ['Prompt 1.md', ''],
    ['prompt-2.txt', ''],
    ['prompt-fix-login.md', 'prompt-fix-login'],
    ['!!!.md', ''],
    ['.prompt.md', ''],
  ])('suggests %j as %j', (fileName, expected) => {
    expect(suggestedNameForFileName(fileName)).toBe(expected)
  })
})

describe('generate', () => {
  it('returns the only free name in the pool', () => {
    expect(generate(new Set(['alpha', 'charlie']), ['alpha', 'bravo', 'charlie'])).toBe('bravo')
  })

  it('falls back to the first free <base>-<n> when the pool is exhausted', () => {
    expect(generate(new Set(['solo']), ['solo'])).toBe('solo-2')
    expect(generate(new Set(['solo', 'solo-2', 'solo-3']), ['solo'])).toBe('solo-4')
  })
})
