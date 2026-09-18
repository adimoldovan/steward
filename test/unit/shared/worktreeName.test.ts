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
  it('accepts ordinary names', () => {
    for (const name of ['aurora', 'issue-gh-42', 'prompt-fix-login', 'feature.wip']) {
      expect(isValid(name)).toBe(true)
    }
  })

  it('rejects empty', () => {
    expect(isValid('')).toBe(false)
  })

  it('rejects names over 200 code points, accepts 200', () => {
    expect(isValid('a'.repeat(200))).toBe(true)
    expect(isValid('a'.repeat(201))).toBe(false)
  })

  it('counts code points, not UTF-16 units — a 200-emoji name is valid', () => {
    // Each emoji here is one code point but two UTF-16 units; a .length-based cap would
    // wrongly reject this at 200 emoji (400 code units).
    expect(isValid('a'.repeat(199) + '\u{1F600}')).toBe(true)
  })

  it.each([
    ['-leading', 'leading -'],
    ['.leading', 'leading .'],
    ['/leading', 'leading /'],
  ])('rejects %s (%s)', (name) => {
    expect(isValid(name)).toBe(false)
  })

  it.each([
    ['trailing.', 'trailing .'],
    ['trailing/', 'trailing /'],
    ['name.lock', 'trailing .lock'],
  ])('rejects %s (%s)', (name) => {
    expect(isValid(name)).toBe(false)
  })

  it('rejects exactly "@"', () => {
    expect(isValid('@')).toBe(false)
  })

  it.each([
    ['a..b', '..'],
    ['a//b', '//'],
    ['a@{b', '@{'],
  ])('rejects %s (contains %s)', (name) => {
    expect(isValid(name)).toBe(false)
  })

  it.each([' ', '~', '^', ':', '?', '*', '[', '\\', '/'])('rejects the forbidden character %j', (bad) => {
    expect(isValid(`a${bad}b`)).toBe(false)
  })

  it('rejects control characters below 0x20 and 0x7f, built at runtime (never literal)', () => {
    expect(isValid(`a${String.fromCharCode(0x09)}b`)).toBe(false)
    expect(isValid(`a${String.fromCharCode(0x1f)}b`)).toBe(false)
    expect(isValid(`a${String.fromCharCode(0x7f)}b`)).toBe(false)
  })
})

describe('slug', () => {
  it('lower-cases and collapses runs of non-alphanumeric to a single dash', () => {
    expect(slug('Fix login')).toBe('fix-login')
    expect(slug('Refactor__the  Parser!')).toBe('refactor-the-parser')
  })

  it('trims leading and trailing dashes', () => {
    expect(slug('- Fix login -')).toBe('fix-login')
  })

  it('returns "" for all-punctuation input', () => {
    expect(slug('!!! ???')).toBe('')
  })

  it('caps during the build, then trims — a cut landing on a dash leaves no trailing dash', () => {
    // 39 "a"s followed by a space: the 40th emitted character is the dash from that space,
    // so the cap-mid-build hits exactly on a dash the trim must then remove.
    const input = 'a'.repeat(39) + ' ' + 'zzzzzzzzzz'
    const result = slug(input)
    expect(result).toBe('a'.repeat(39))
    expect(result).toHaveLength(39)
    expect(result.endsWith('-')).toBe(false)
  })

  it('caps at 40 for a long run with no dash near the boundary', () => {
    const result = slug('a'.repeat(100))
    expect(result).toHaveLength(40)
  })

  it('a non-empty slug always satisfies isValid', () => {
    for (const text of ['Fix login', '!!!', '..dots..', 'weird~name*', 'a', 'x'.repeat(300), '---', '000']) {
      const s = slug(text)
      if (s !== '') expect(isValid(s)).toBe(true)
    }
  })
})

describe('suggestedNameForPromptText', () => {
  it('slugs the first line', () => {
    expect(suggestedNameForPromptText('Fix login')).toBe('fix-login')
  })

  it('skips leading blank lines and ignores lines after the first usable one', () => {
    expect(suggestedNameForPromptText('\n  \nFix login\nand more detail below')).toBe('fix-login')
  })

  it('skips a generic prompt-N marker line', () => {
    expect(suggestedNameForPromptText('Prompt 1\nAdd drag and drop')).toBe('add-drag-and-drop')
    expect(suggestedNameForPromptText('prompt-2\nFix login')).toBe('fix-login')
    expect(suggestedNameForPromptText('prompt\nFix login')).toBe('fix-login')
  })

  it('does not add a prompt- prefix to the derived name', () => {
    expect(suggestedNameForPromptText('Fix login')).not.toMatch(/^prompt-/)
  })

  it('keeps a line that only starts with "prompt" but carries real content', () => {
    expect(suggestedNameForPromptText('Prompt engineering guide')).toBe('prompt-engineering-guide')
  })

  it('is "" when the only meaningful line is a marker', () => {
    expect(suggestedNameForPromptText('Prompt 3')).toBe('')
  })

  it('is "" for blank text', () => {
    expect(suggestedNameForPromptText('')).toBe('')
    expect(suggestedNameForPromptText('   \n\t\n  ')).toBe('')
  })

  it('is "" when the first line slugs to nothing', () => {
    expect(suggestedNameForPromptText('!!! ???')).toBe('')
  })

  it('splits CRLF as one line break', () => {
    expect(suggestedNameForPromptText('Fix login\r\nand more')).toBe('fix-login')
  })

  it('a non-empty suggestion always satisfies isValid', () => {
    for (const text of ['Fix login', '!!!', '..dots..', 'weird~name*', 'a', 'x'.repeat(300)]) {
      const name = suggestedNameForPromptText(text)
      if (name !== '') expect(isValid(name)).toBe(true)
    }
  })
})

describe('suggestedNameForFileName', () => {
  it('slugs the basename with its last dot-suffix dropped', () => {
    expect(suggestedNameForFileName('Fix Login.md')).toBe('fix-login')
    expect(suggestedNameForFileName('add_export.txt')).toBe('add-export')
    expect(suggestedNameForFileName('notes')).toBe('notes')
  })

  it('drops only the last dot-suffix, not every dot', () => {
    expect(suggestedNameForFileName('v1.2 release notes.markdown')).toBe('v1-2-release-notes')
  })

  it('is "" for a generic prompt-N file name', () => {
    expect(suggestedNameForFileName('prompt.md')).toBe('')
    expect(suggestedNameForFileName('Prompt 1.md')).toBe('')
    expect(suggestedNameForFileName('prompt-2.txt')).toBe('')
  })

  it('keeps a file name that only starts with "prompt" but carries real content', () => {
    expect(suggestedNameForFileName('prompt-fix-login.md')).toBe('prompt-fix-login')
  })

  it('is "" for an unusable stem', () => {
    expect(suggestedNameForFileName('!!!.md')).toBe('')
    expect(suggestedNameForFileName('.prompt.md')).toBe('')
  })

  it('a non-empty suggestion is always <= 40 chars and satisfies isValid', () => {
    for (const fileName of ['Fix Login.md', 'v1.2 release notes.markdown', 'x'.repeat(300) + '.md']) {
      const name = suggestedNameForFileName(fileName)
      expect(name).not.toBe('')
      expect(name.length).toBeLessThanOrEqual(40)
      expect(isValid(name)).toBe(true)
    }
  })
})

describe('NAMES', () => {
  it('every pooled name satisfies isValid', () => {
    for (const name of NAMES) expect(isValid(name)).toBe(true)
  })

  it('has no duplicates', () => {
    expect(NAMES.length).toBe(new Set(NAMES).size)
  })
})

describe('generate', () => {
  it('returns the only free name in the pool', () => {
    const pool = ['alpha', 'bravo', 'charlie']
    expect(generate(new Set(['alpha', 'charlie']), pool)).toBe('bravo')
  })

  it('never returns an excluded name, across many draws', () => {
    const used = new Set(['aurora', 'cobalt', 'zephyr', 'nebula'])
    for (let i = 0; i < 200; i++) {
      expect(used.has(generate(used))).toBe(false)
    }
  })

  it('falls back to <base>-<n> when the pool is exhausted', () => {
    const pool = ['solo']
    expect(generate(new Set(['solo']), pool)).toBe('solo-2')
  })

  it('skips already-used suffixes in the exhaustion fallback', () => {
    const pool = ['solo']
    expect(generate(new Set(['solo', 'solo-2', 'solo-3']), pool)).toBe('solo-4')
  })

  it('exhaustion fallback picks the base via the injected random, not always the first pool entry', () => {
    const pool = ['alpha', 'bravo']
    const used = new Set(['alpha', 'bravo'])
    expect(generate(used, pool, () => 0)).toBe('alpha-2')
    expect(generate(used, pool, () => 0.99)).toBe('bravo-2')
  })
})
