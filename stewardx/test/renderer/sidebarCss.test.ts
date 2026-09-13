import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()`: the latter holds only while Vitest is
// launched from `stewardx/`.
const here = dirname(fileURLToPath(import.meta.url))
const css = readFileSync(join(here, '..', '..', 'src', 'renderer', 'sidebar.css'), 'utf8')

// Review Important 2: `.name-idle` etc. set `color` directly on the name/label span, which
// always beats an inherited value from `.sidebar-row--selected` regardless of the ancestor
// rule's specificity — a selected row's name stayed muted grey on the blue selection
// background. This asserts the override survives, rather than a computed-style check:
// happy-dom's getComputedStyle does not reliably resolve descendant-combinator specificity
// (verified empirically against a minimal repro), so a computed-color assertion here would be
// a false-negative-prone test, not a real regression guard.
describe('sidebar.css selection cascade', () => {
  it('overrides the name-style color on a selected row, for both the row name and the group label', () => {
    const nameIdx = css.indexOf('.sidebar-row--selected .sidebar-name')
    expect(nameIdx).toBeGreaterThan(-1)
    const block = css.slice(nameIdx, css.indexOf('}', nameIdx) + 1)
    expect(block).toContain('.sidebar-row__label')
    expect(block).toContain('color: inherit')
  })
})

// In the archived modal the reversible action (Unarchive) and the irreversible one (Remove) sat on
// the same primary button style. Both are single-class selectors, so the quieter one only wins by
// coming later in the file.
describe('sidebar.css archived modal actions', () => {
  it('gives Remove a quieter style than Unarchive, in a rule that follows the base one', () => {
    const base = css.indexOf('.archived-row__action,')
    const secondary = css.indexOf('.archived-row__action--secondary {')
    expect(base).toBeGreaterThan(-1)
    expect(secondary).toBeGreaterThan(base)
    expect(css.slice(secondary, css.indexOf('}', secondary) + 1)).toContain('background: transparent')
  })
})
