import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()`: the latter holds only while Vitest is
// launched from `steward/`.
const here = dirname(fileURLToPath(import.meta.url))
const css = readFileSync(join(here, '..', '..', '..', 'src', 'renderer', 'viewer.css'), 'utf8')

function ruleFor(selector: string): string {
  const index = css.indexOf(`${selector} {`)
  expect(index, `expected a "${selector}" rule in viewer.css`).toBeGreaterThan(-1)
  return css.slice(index, css.indexOf('}', index) + 1)
}

// The tab strip's look is only half in `tabBar.ts`: it sets the classes, and these rules are what
// they mean. A test asserting the class alone would pass with the rule deleted.
describe('viewer.css tab strip', () => {
  // FileViewerView.swift:143 — the strip is a fixed 30pt, drawn even with no tabs.
  it('sets the tab strip height to 38px', () => {
    expect(ruleFor('.tab-bar')).toContain('height: 38px')
  })

  it('draws a preview tab in italic', () => {
    expect(ruleFor('.tab--preview')).toContain('font-style: italic')
  })

  it('draws the dirty dot as a dot', () => {
    const rule = ruleFor('.tab__dot')
    expect(rule).toContain('border-radius: var(--radius-round)')
    expect(rule).toContain('width: 8px')
  })
})

describe('viewer.css alert', () => {
  // The backdrop is the modality: it has to cover the tab strip as well as the pane, or a tab
  // could be clicked out from under an alert that is deciding that tab's fate.
  it('covers the whole column, tab strip included', () => {
    const rule = ruleFor('.viewer-alert-backdrop')
    expect(rule).toContain('position: absolute')
    expect(rule).toContain('inset: 0')
    expect(ruleFor('.file-viewer')).toContain('position: relative')
  })

  // The 240px minimum column is narrower than the alert's 360px width; this is what stops it
  // overflowing rather than the flex-shrink it would otherwise fall back on.
  it('shrinks to fit a column narrower than its width', () => {
    expect(ruleFor('.viewer-alert')).toContain('width: min(360px, 100%)')
  })
})

describe('viewer.css diff pane', () => {
  // Monaco lays itself out against its container: an unsized one renders a zero-height editor.
  it('gives the diff pane the whole column, as the file editor has', () => {
    const rule = ruleFor('.diff-editor-pane')
    expect(rule).toContain('flex: 1')
    expect(rule).toContain('min-height: 0')
  })
})
