import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()`: the latter holds only while Vitest is
// launched from `stewardx/`.
const here = dirname(fileURLToPath(import.meta.url))
const css = readFileSync(join(here, '..', '..', 'src', 'renderer', 'fileTree.css'), 'utf8')

function ruleFor(selector: string): string {
  const index = css.indexOf(`${selector} {`)
  expect(index, `expected a "${selector}" rule in fileTree.css`).toBeGreaterThan(-1)
  return css.slice(index, css.indexOf('}', index) + 1)
}

// The brief's two exact, ported constants (survey `FileBrowserView.swift:422` and `:914`) live
// only in this file — nothing in fileTree.ts holds them, so only this test would notice either
// one drifting.
describe('fileTree.css row metrics', () => {
  it('sets the row height to 22px', () => {
    expect(ruleFor('.file-row')).toContain('height: 22px')
  })

  it('sets the row name to 11px', () => {
    expect(ruleFor('.file-row__name')).toContain('font-size: 11px')
  })
})
