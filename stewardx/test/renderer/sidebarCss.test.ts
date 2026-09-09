import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()`: the latter holds only while Vitest is
// launched from `stewardx/`. `fileURLToPath` is given the string, not a `URL` — happy-dom
// replaces the global `URL` with its own, which node's `fileURLToPath` rejects.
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
