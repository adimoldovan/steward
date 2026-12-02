import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()`: the latter holds only while Vitest is
// launched from `steward/`.
const here = dirname(fileURLToPath(import.meta.url))
const css = readFileSync(join(here, '..', '..', '..', 'src', 'renderer', 'fileTree.css'), 'utf8')

function ruleFor(selector: string): string {
  const index = css.indexOf(`${selector} {`)
  expect(index, `expected a "${selector}" rule in fileTree.css`).toBeGreaterThan(-1)
  return css.slice(index, css.indexOf('}', index) + 1)
}

// R8: an unavailable folder's detail is its full absolute path, which has no spaces to wrap on.
describe('fileTree.css message wrapping', () => {
  it('lets the message title and detail wrap a path with no spaces', () => {
    expect(ruleFor('.file-tree-message__title,\n.file-tree-message__detail')).toContain('overflow-wrap: break-word')
  })
})
