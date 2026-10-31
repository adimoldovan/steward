import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { WORK_STATUSES } from '../../../src/shared/status.ts'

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
    const block = css.slice(secondary, css.indexOf('}', secondary) + 1)
    expect(block).toContain('background: var(--surface)')
    expect(block).not.toContain('var(--accent)')
  })
})

// The sidebar row's "+" and its in-flight spinner (`sidebarRows.ts`), and the worktree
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

/** Every collapsed-rail selector the file hides, however the rule that hides it is spelled: a lookup
    for one spelling passes while a comma-joined or separate rule hides the same box. Module scope,
    because the logo box's rules are asserted against it too and they are not rail-scoped. */
const hiddenInRail = (): string[] =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^}]*)\}/g)]
    .filter(([, , body]) => /display:\s*none/.test(body!))
    .flatMap(([, selectors]) => selectors!.split(','))
    .map((one) => one.trim())
    .filter((one) => one.includes('--sidebar-collapsed'))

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

  // The dedup moved `margin-left: auto` out of the shared ring rule, and deleting the rule it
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

  // 1300 is above every other overlay in the app (menus/prompts 1000, the archived modal
  // 1100, both sheets 1200) — a window-wide modal must not paint under one that's already open.
  it('stacks the worktree-error alert above every other overlay', () => {
    const idx = css.indexOf('.sidebar-alert-backdrop {')
    const block = css.slice(idx, css.indexOf('}', idx) + 1)
    expect(block).toContain('z-index: 1300')
  })
})

// The PR line's state classes carry the only colour the badge, the PR icon's CI tint and the approval glyph have:
// the markup sets no inline colour, so a class missing here renders an untinted mark.
describe('sidebar.css pull request marks', () => {
  it.each([
    ['.sidebar-pr-badge--merged', '--hue-purple'],
    ['.sidebar-pr-badge--closed', '--hue-red'],
    ['.sidebar-row__icon.sidebar-ci-icon--passed', '--hue-green'],
    ['.sidebar-row__icon.sidebar-ci-icon--running', '--hue-yellow'],
    ['.sidebar-row__icon.sidebar-ci-icon--failed', '--hue-red'],
    ['.sidebar-approval-badge--byViewer', '--hue-green'],
    ['.sidebar-approval-badge--ofViewersPullRequest', '--hue-green'],
  ])('%s is coloured from %s', (selector, token) => {
    expect(ruleBlock(selector)).toContain(`color: var(${token}`)
  })

  it('keeps the PR number readable on a selected row', () => {
    expect(ruleBlock('.sidebar-row--selected .sidebar-pr-number')).toContain('color: inherit')
  })
})

/**
 * Driven off `WORK_STATUSES` rather than a table of its own, because the glyph's colour is its only
 * per-status difference: a `WorkStatus` added without a tint rule renders in the row's own text
 * colour, a marker that is there and says nothing. The leading `[{;\s]` is load-bearing —
 * `background-color: var(--…)` passes without it.
 */
describe('sidebar.css work status marks', () => {
  it.each(WORK_STATUSES)('%s is coloured from a token', (status) => {
    expect(ruleBlock(`.sidebar-work-status-badge--${status}`)).toMatch(/[{;\s]color:\s*var\(--/)
  })
})

// The grid auto-places its four children, so a `display: none` on the sidebar or its resizer moves
// every later child up a track — which put the panes in the sidebar's own column and emptied the
// window. A collapse must therefore narrow the tracks and leave the boxes in place.
describe('sidebar.css collapsed layout', () => {
  const start = css.indexOf('.app-layout--sidebar-collapsed {')
  const block = css.slice(start, css.indexOf('}', start) + 1)

  it('keeps three tracks, with a rail in the first', () => {
    expect(start).toBeGreaterThan(-1)
    expect(block).toMatch(/grid-template-columns:\s*\d+px 0 minmax\(0, 1fr\)/)
  })

  // Against the whole file, not a selector spelled one way: the regression arrives as whatever
  // selector someone reaches for, and a lookup for one spelling passes while another hides the box.
  it('takes neither the sidebar nor the resizer out of the grid, however the rule is spelled', () => {
    const hidden = hiddenInRail().filter((one) => /\.sidebar(-resizer)?$/.test(one))

    expect(hidden).toEqual([])
  })

  it('hides the text the rail has no room for', () => {
    const hides = css.indexOf('.app-layout--sidebar-collapsed .sidebar-name')
    expect(hides).toBeGreaterThan(-1)
    expect(css.slice(hides, css.indexOf('}', hides) + 1)).toContain('display: none')
  })

  // The text column is one box in the markup, so the rail has to hide it by name. Hiding only the
  // name and the path leaves it behind as a `flex: 1` item, which eats the row and pushes the logo
  // off the centre the rail sets.
  it('hides the workspace row\'s text column, not only the lines inside it', () => {
    expect(hiddenInRail()).toContain('.app-layout--sidebar-collapsed .sidebar-row__text')
  })
})

/**
 * The owner logo and the initial it falls back to are one 22px box, shown in both sidebar states —
 * so neither rule may be scoped to the rail. They were, while the logo was a rail-only mark.
 */
describe('sidebar.css worktree separator', () => {
  it('draws between adjacent worktree rows and hides in the rail', () => {
    expect(ruleBlock('.sidebar-row--worktree + .sidebar-row--worktree::before')).toContain("content: ''")
    expect(ruleBlock('.app-layout--sidebar-collapsed .sidebar-row--worktree + .sidebar-row--worktree::before')).toContain('content: none')
  })
})

describe('sidebar.css workspace logo box', () => {
  it('shows the initial in both sidebar states, not only in the rail', () => {
    expect(ruleBlock('.sidebar-row--workspace::before')).toContain('content: attr(data-initial)')
    expect(css).not.toContain('--sidebar-collapsed .sidebar-row--workspace::before')
  })

  it('drops the initial for a row whose logo loaded, in both states', () => {
    expect(ruleBlock('.sidebar-row--workspace:has(.sidebar-logo)::before')).toContain('content: none')
    expect(css).not.toContain('--sidebar-collapsed .sidebar-row--workspace:has')
  })

  // MUTATION: a `display: none` base rule with a rail-only `display: block` is what made the logo
  // rail-only. Nothing else in the file may hide it either.
  it('never hides the logo itself', () => {
    expect(hiddenInRail().some((one) => one.endsWith('.sidebar-logo'))).toBe(false)
    expect(ruleBlock('.sidebar-logo')).not.toContain('display: none')
  })

  it('gives the logo and the initial the same box', () => {
    for (const selector of ['.sidebar-logo', '.sidebar-row--workspace::before']) {
      expect(ruleBlock(selector)).toContain('width: 22px')
      expect(ruleBlock(selector)).toContain('height: 22px')
      expect(ruleBlock(selector)).toContain('border-radius: var(--radius-sm)')
    }
  })

  // The banner is the only surface a broken `workspaces.json` ever reaches, so a rail that hides it
  // leaves the app looking like it lost every workspace.
  it('keeps the config-error banner visible in the rail', () => {
    const hidesText = hiddenInRail().some((one) => one.endsWith('.sidebar-banner__message'))
    const hidesBanner = hiddenInRail().some((one) => one.endsWith('.sidebar-banner'))

    expect(hidesText).toBe(true)
    expect(hidesBanner).toBe(false)
  })
})

/**
 * The worktree hover sheet (g-106). Every class it puts in the markup needs a rule, and two of the
 * rules are load-bearing rather than cosmetic.
 */
describe('sidebar.css worktree hover sheet', () => {
  // The body is `user-select: none`, so the card has to opt back in or the pointer it keeps can
  // select nothing.
  it('takes the pointer, and lets its text be selected', () => {
    const block = ruleBlock('.worktree-sheet')
    expect(block).not.toContain('pointer-events: none')
    expect(block).toContain('user-select: text')
  })

  // Positioned against a row's viewport rectangle, so it cannot be `absolute` to a scrolling column.
  it('positions the card against the window', () => {
    expect(ruleBlock('.worktree-sheet')).toContain('position: fixed')
  })

  // A tie is settled by DOM order, and the card is appended last — so at the row menu's own z-1000
  // a 350px tooltip would paint over the menu it sits beside. It has to be strictly below. The row
  // menu is `.file-tree-menu`, which is in another stylesheet: read from there, or the one pairing
  // this rule exists for goes unpinned.
  it('stacks below the row menu and the two prompts', () => {
    const fileTreeCss = readFileSync(join(here, '..', '..', '..', 'src', 'renderer', 'fileTree.css'), 'utf8')
    const zIndexIn = (source: string, selector: string): number => {
      // A selector can share its rule with others (`.name-prompt,\n.settings-prompt {`).
      const start = source.search(new RegExp(`\\${selector}\\s*[,{]`))
      expect(start, `expected a rule for ${selector}`).toBeGreaterThanOrEqual(0)
      const rule = source.slice(start)
      const found = /z-index:\s*(\d+)/.exec(rule.slice(0, rule.indexOf('}')))
      expect(found, `expected a z-index on ${selector}`).not.toBeNull()
      return Number(found![1])
    }
    const own = zIndexIn(css, '.worktree-sheet')
    expect(own, '.file-tree-menu').toBeLessThan(zIndexIn(fileTreeCss, '.file-tree-menu'))
    expect(own, '.name-prompt').toBeLessThan(zIndexIn(css, '.name-prompt'))
    expect(own, '.settings-prompt').toBeLessThan(zIndexIn(css, '.settings-prompt'))
  })

  // The card is closed from a `scroll` bound on `.sidebar`. Moving the overflow to `.sidebar-list`
  // would leave that handler bound to an element that never scrolls, with nothing else to catch it.
  it('keeps the scrollport on .sidebar, where the scroll-close is bound', () => {
    expect(ruleBlock('.sidebar')).toContain('overflow-y: auto')
  })

  it('sizes the card and clamps it to the window', () => {
    const block = ruleBlock('.worktree-sheet')
    expect(block).toContain('box-sizing: border-box')
    expect(block).toContain('width: 350px')
    expect(block).toContain('max-height: calc(100vh - 16px)')
    expect(block).toContain('overflow: auto')
  })

  it.each([
    '.worktree-sheet__name',
    '.worktree-sheet__section',
    '.worktree-sheet__label',
    '.worktree-sheet__branch',
    '.worktree-sheet__empty',
    '.worktree-sheet__author',
    '.worktree-sheet__pr-head',
    '.worktree-sheet__pr-number',
    '.worktree-sheet__pr-title',
    '.worktree-sheet__badge',
    '.worktree-sheet__checks',
    '.worktree-sheet__reviewers',
    '.worktree-sheet__reviewer',
  ])('%s is styled', (selector) => {
    expect(rulesFor(selector).length, `expected a CSS rule naming ${selector}`).toBeGreaterThan(0)
  })

  it.each(['open', 'merged', 'closed', 'draft'])('tints the %s badge', (state) => {
    expect(rulesFor(`.worktree-sheet__badge--${state}`).length).toBeGreaterThan(0)
  })

  it.each(['passed', 'running', 'failed'])('tints the %s check icon', (status) => {
    expect(rulesFor(`.worktree-sheet__check-icon--${status}`).length).toBeGreaterThan(0)
  })

  it.each(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'PENDING'])('tints the %s reviewer icon', (state) => {
    expect(rulesFor(`.worktree-sheet__reviewer-icon--${state}`).length).toBeGreaterThan(0)
  })
})

// Issue #107: both prompts open in the middle of the window, not at the click.
describe('centred prompts', () => {
  it.each(['.name-prompt', '.settings-prompt'])('%s is a full-window scrim that centres its panel', (selector) => {
    const block = ruleBlock(selector)
    for (const declaration of ['position: fixed', 'inset: 0', 'align-items: center', 'justify-content: center']) {
      expect(block).toContain(declaration)
    }
  })

  // There is no global box-sizing reset, so `width: 100%` plus padding and border overflowed the
  // settings body by 22px and gave it a horizontal scrollbar.
  it.each(['.name-prompt__field', '.settings-prompt__field'])('%s counts its padding inside its width', (selector) => {
    expect(ruleBlock(selector)).toContain('box-sizing: border-box')
  })
})
