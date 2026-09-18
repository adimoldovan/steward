import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()`: the latter holds only while Vitest is
// launched from `stewardx/`.
const here = dirname(fileURLToPath(import.meta.url))
const css = readFileSync(join(here, '..', '..', '..', 'src', 'renderer', 'sidebar.css'), 'utf8')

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
    const base = css.indexOf('.archived-row__action {')
    const secondary = css.indexOf('.archived-row__action--secondary {')
    expect(base).toBeGreaterThan(-1)
    expect(secondary).toBeGreaterThan(base)
    expect(css.slice(secondary, css.indexOf('}', secondary) + 1)).toContain('background: transparent')
  })
})

// Task 9b: the sidebar row's "+" and its in-flight spinner (`sidebarRows.ts`), and the worktree
// error alert's window-wide backdrop (`sidebar.ts`) — new classes that would otherwise exist only
// in the markup, with nothing in the stylesheet actually rendering them.
/**
 * The declaration block of the rule that names `selector`, wherever in that rule's selector list it
 * sits. An `indexOf` on the literal source text pinned the list's *order* instead, so adding a
 * sibling selector or re-ordering the list — neither of which changes a rendered pixel — reddened
 * these with "expected -1 to be greater than -1".
 */
function rulesFor(selector: string): string[] {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('}')
    .filter(
      (candidate) =>
        candidate.includes('{') &&
        candidate
          .slice(0, candidate.indexOf('{'))
          .split(',')
          .some((one) => one.trim() === selector),
    )
}

function ruleBlock(selector: string): string {
  const blocks = rulesFor(selector)
  expect(blocks[0], `expected a CSS rule naming ${selector}`).toBeDefined()
  return blocks[0]!
}

describe('sidebar.css worktree creation classes', () => {
  it('styles the "+" button', () => {
    expect(css).toContain('.sidebar-add-worktree {')
  })

  // Every in-flight ring in this file, named one by one: each must resolve to a rule that animates,
  // so dropping one from the shared selector list (or letting it fall out of the file) is caught
  // rather than passing because a sibling still matches.
  it.each(['.sidebar-add-worktree-spinner', '.sidebar-row-spinner', '.archived-row__spinner'])(
    '%s animates with the shared viewer-spin keyframes, not a second one',
    (selector) => {
      expect(ruleBlock(selector)).toContain('animation: viewer-spin')
    },
  )

  // MIN-3: the dedup moved `margin-left: auto` out of the shared ring rule, and deleting the rule it
  // moved into left the suite green — the `it.each` above asserts the animation and nothing else, so
  // both sidebar spinners would jump off the trailing edge unnoticed. The two that replace a control
  // at the row's trailing edge keep it; the archived row's, whose own flex layout places it, must
  // not, since separating the two was the point of splitting the rule.
  it.each(['.sidebar-add-worktree-spinner', '.sidebar-row-spinner'])(
    '%s sits at the row’s trailing edge, where the control it replaces was',
    (selector) => {
      expect(rulesFor(selector).join('\n')).toContain('margin-left: auto')
    },
  )

  it('does not push the archived row’s spinner off its own flex layout', () => {
    expect(rulesFor('.archived-row__spinner').join('\n')).not.toContain('margin-left')
  })

  it('defines the keyframes nowhere in this file', () => {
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

// The PR line's state classes carry the only colour the badge, the dot and the approval glyph have:
// the markup sets no inline colour, so a class missing here renders an untinted mark.
describe('sidebar.css pull request marks', () => {
  it.each([
    ['.sidebar-pr-badge--merged', '--vscode-charts-purple'],
    ['.sidebar-pr-badge--closed', '--vscode-charts-red'],
    ['.sidebar-ci-dot--passed', '--vscode-charts-green'],
    ['.sidebar-ci-dot--running', '--vscode-charts-yellow'],
    ['.sidebar-ci-dot--failed', '--vscode-charts-red'],
    ['.sidebar-approval-badge--byViewer', '--vscode-charts-green'],
    ['.sidebar-approval-badge--ofViewersPullRequest', '--vscode-charts-green'],
  ])('%s is coloured from %s', (selector, token) => {
    expect(ruleBlock(selector)).toContain(`color: var(${token}`)
  })

  it('keeps the PR number readable on a selected row', () => {
    expect(ruleBlock('.sidebar-row--selected .sidebar-pr-number')).toContain('color: inherit')
  })
})
