import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * `main.ts` sets `sandbox: true`, so the preload runs with no Node core-module `require` — a value
 * import from a `node:` module throws at module load, `contextBridge.exposeInMainWorld` never runs,
 * and `window.stewardx` is silently never defined. `npm test` cannot see that: it runs the preload
 * under Vitest's Node environment, which has no sandbox and happily resolves `node:os`. Only a real
 * `npm run test:e2e` catches the dead bridge — this is the static guard so the mistake cannot land
 * again unnoticed between e2e runs. `import type` from a `node:` module is erased at build and is
 * harmless; a value import (or a mixed import with even one non-type binding) is not.
 */
const source = readFileSync(fileURLToPath(new URL('../../src/preload/preload.ts', import.meta.url)), 'utf8')

describe('preload.ts stays sandbox-safe', () => {
  it('imports nothing but types from node: modules', () => {
    const nodeImportLines = source
      .split('\n')
      .filter((line) => /^\s*import\b.*from\s+['"]node:/.test(line))
      .filter((line) => !/^\s*import\s+type\b/.test(line))

    expect(
      nodeImportLines,
      'A value import from a node: module kills the whole preload under sandbox: true — the ' +
        'preload may only import types from node:, plus values from electron and ../shared/.',
    ).toEqual([])
  })
})
