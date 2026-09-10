import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()` — the same reason `panesCss.test.ts` gives.
const here = dirname(fileURLToPath(import.meta.url))
const rendererDir = join(here, '..', '..', 'src', 'renderer')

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
