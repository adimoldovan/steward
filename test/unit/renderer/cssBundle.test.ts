import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()` — the same reason `panesCss.test.ts` gives.
const here = dirname(fileURLToPath(import.meta.url))
const rendererDir = join(here, '..', '..', '..', 'src', 'renderer')

/**
 * Every other CSS test in this suite reads its stylesheet off disk, so all of them stay green for a
 * stylesheet nothing imports — and esbuild bundles only what the entry point reaches. That is how
 * `fileTree.css` and `viewer.css` were written in Phase 3 and shipped by nothing: the file tree and
 * the viewer would have rendered completely unstyled with 626 tests passing.
 */
describe('the renderer entry point', () => {
  it('imports every stylesheet in the renderer, so esbuild puts all of them in the bundle', () => {
    const entry = readFileSync(join(rendererDir, 'main.ts'), 'utf8')
    const imported = new Set([...entry.matchAll(/^import '\.\/([\w.-]+\.css)'$/gm)].map((match) => match[1]))
    const onDisk = readdirSync(rendererDir).filter((name) => name.endsWith('.css'))

    expect(onDisk.length).toBeGreaterThan(0)
    expect([...onDisk].sort()).toEqual([...imported].sort())
  })
})

/**
 * A `var()` on a custom property nothing defines is invalid at computed-value time: the whole
 * declaration is dropped, silently. `.panel-button` shipped `background: var(--vscode-button-
 * secondaryBackground)` against a token that was never in `:root`, so every Cancel button in the
 * app drew with no fill at all — and no test, and no console warning, said a word. A token used
 * with no fallback must be defined somewhere in the renderer's own stylesheets.
 */
describe('the renderer stylesheets', () => {
  it('define every custom property they use without a fallback', () => {
    const all = readdirSync(rendererDir)
      .filter((name) => name.endsWith('.css'))
      .map((name) => ({ name, css: readFileSync(join(rendererDir, name), 'utf8') }))

    const defined = new Set(all.flatMap(({ css }) => [...css.matchAll(/^\s*(--[\w-]+)\s*:/gm)].map((m) => m[1]!)))
    const undefinedUses = all.flatMap(({ name, css }) =>
      [...css.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)]
        .map((match) => match[1]!)
        .filter((token) => !defined.has(token))
        .map((token) => `${name}: ${token}`),
    )

    expect(defined.size).toBeGreaterThan(0)
    expect([...new Set(undefinedUses)].sort()).toEqual([])
  })
})
