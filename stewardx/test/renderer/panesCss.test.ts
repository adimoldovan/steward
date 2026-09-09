import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve(process.cwd(), 'src/renderer/panes.css'), 'utf8')

// ⌘2/⌘3 move focus between two panes that otherwise look identical, so the ring is the only
// feedback that the chord did anything. Asserted as CSS text rather than a computed style:
// happy-dom does no layout and does not resolve descendant-combinator specificity.
describe('panes.css focus ring', () => {
  it('draws an inset ring on the focused pane', () => {
    const index = css.indexOf('.terminal-pane:focus-within')
    expect(index).toBeGreaterThan(-1)
    const block = css.slice(index, css.indexOf('}', index) + 1)
    expect(block).toContain('var(--vscode-focusBorder)')
    expect(block).toContain('outline-offset: -2px')
  })
})
