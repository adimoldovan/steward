import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { FILE_CATEGORIES, iconClasses } from '../../../src/shared/fileTree.ts'

describe('iconClasses', () => {
  it('gives a directory the folder codicon and its own colour class', () => {
    expect(iconClasses('src', true, 'file-row__icon')).toBe('codicon codicon-folder file-row__icon file-icon--directory')
  })

  it('colours a file by its category, not by the block it is drawn in', () => {
    expect(iconClasses('main.ts', false, 'file-row__icon')).toContain('file-icon--code')
    expect(iconClasses('main.ts', false, 'command-palette__row-icon')).toContain('file-icon--code')
    expect(iconClasses('README.md', false, 'file-row__icon')).toContain('file-icon--text')
    expect(iconClasses('theme.css', false, 'file-row__icon')).toContain('file-icon--stylesheet')
    expect(iconClasses('logo.png', false, 'file-row__icon')).toContain('file-icon--image')
  })

  it('leaves an unrecognised file on the muted default', () => {
    expect(iconClasses('notes.qqq', false, 'file-row__icon')).toContain('file-icon--generic')
  })

  it('keeps the block class, which is what positions the icon', () => {
    expect(iconClasses('main.ts', false, 'file-row__icon')).toContain(' file-row__icon ')
  })
})

/**
 * The colour rules live in `theme.css`, which is bundled before the per-pane stylesheets. Those
 * set the muted default on the same icon with a single-class selector, so the colour rules only
 * win by being qualified with `.codicon` as well — the bug that shipped these icons uncoloured.
 */
describe('theme.css file icon colours', () => {
  // Resolved from this file, not from `process.cwd()`, as `sidebarCss.test.ts` does.
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'src', 'renderer', 'theme.css'), 'utf8')

  // `config` and `generic` are the two that keep the muted default on purpose, so they have no rule
  // of their own. Every other category is walked from `FILE_CATEGORIES` rather than a list copied
  // here: a category added to the union without a colour rule must redden this, which is the whole
  // point of the test and is exactly what a hardcoded list cannot do.
  const coloured = ['directory', ...FILE_CATEGORIES.filter((one) => one !== 'config' && one !== 'generic')]

  it.each(coloured)('outranks the block rules that set the muted default, for %s', (category) => {
    expect(css).toContain(`.codicon.file-icon--${category}`)
    expect(css).not.toMatch(new RegExp(`(^|[\\s,])\\.file-icon--${category}\\b`, 'm'))
  })

  it('leaves the deliberately uncoloured categories without a rule', () => {
    for (const category of ['config', 'generic']) {
      expect(css).not.toContain(`.codicon.file-icon--${category}`)
    }
  })
})
