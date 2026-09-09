import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()`: the latter holds only while Vitest is
// launched from `stewardx/`. `fileURLToPath` is given the string, not a `URL` — happy-dom
// replaces the global `URL` with its own, which node's `fileURLToPath` rejects.
const here = dirname(fileURLToPath(import.meta.url))
const css = readFileSync(join(here, '..', '..', 'src', 'renderer', 'panes.css'), 'utf8')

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
