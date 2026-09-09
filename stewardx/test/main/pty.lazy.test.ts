import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * `node-pty` is a native binding built for Electron's ABI. Importing `src/main/pty.ts` must not
 * load it, so the unit suite never depends on that build — `defaultSpawn` requires it on first call.
 */
describe('the node-pty seam', () => {
  it('loads nothing when the module is imported', async () => {
    const required = createRequire(import.meta.url)
    expect(Object.keys(required.cache).some((path) => path.includes('node-pty'))).toBe(false)
    const module = await import('../../src/main/pty.ts')
    expect(typeof module.defaultSpawn).toBe('function')
    expect(Object.keys(required.cache).some((path) => path.includes('node-pty'))).toBe(false)
  })

  it('can resolve node-pty from the seed the ESM fallback uses, without loading it', () => {
    const fallback = createRequire(join(process.cwd(), 'index.cjs'))
    expect(fallback.resolve('node-pty')).toContain('node-pty')
    expect(Object.keys(fallback.cache).some((path) => path.includes('node-pty'))).toBe(false)
  })
})
