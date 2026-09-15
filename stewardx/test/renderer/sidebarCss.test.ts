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

// Task 9b: the sidebar row's "+" and its in-flight spinner (`sidebarRows.ts`), and the worktree
// error alert's window-wide backdrop (`sidebar.ts`) — new classes that would otherwise exist only
// in the markup, with nothing in the stylesheet actually rendering them.
describe('sidebar.css worktree creation classes', () => {
  it('styles the "+" button', () => {
    expect(css).toContain('.sidebar-add-worktree {')
  })

  it('animates the in-flight spinner with the shared viewer-spin keyframes, not a second one', () => {
    const idx = css.indexOf('.sidebar-add-worktree-spinner {')
    expect(idx).toBeGreaterThan(-1)
    const block = css.slice(idx, css.indexOf('}', idx) + 1)
    expect(block).toContain('animation: viewer-spin')
    // The keyframes rule itself lives only in viewer.css — this file must reuse it, not define a
    // second one of its own (the string below is that rule's own opening, not the property name).
    expect(css).not.toContain('@' + 'keyframes')
  })

  it('positions the worktree-error alert backdrop fixed to the window, not absolute to a column', () => {
    const idx = css.indexOf('.sidebar-alert-backdrop {')
    expect(idx).toBeGreaterThan(-1)
    const block = css.slice(idx, css.indexOf('}', idx) + 1)
    expect(block).toContain('position: fixed')
    expect(block).toContain('inset: 0')
  })

  // MIN-9: 1300 is above every other overlay in the app (menus/prompts 1000, the archived modal
  // 1100, both sheets 1200) — a window-wide modal must not paint under one that's already open.
  it('stacks the worktree-error alert above every other overlay', () => {
    const idx = css.indexOf('.sidebar-alert-backdrop {')
    const block = css.slice(idx, css.indexOf('}', idx) + 1)
    expect(block).toContain('z-index: 1300')
  })
})
