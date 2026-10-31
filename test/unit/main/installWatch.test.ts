import { mkdtempSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { installChanged } from '../../../src/main/installWatch.ts'

describe('installChanged', () => {
  it('is false until the file is replaced, then true', () => {
    const dir = mkdtempSync(join(tmpdir(), 'install-watch-'))
    const path = join(dir, 'Steward')
    writeFileSync(path, 'old')
    const changed = installChanged(path)
    expect(changed()).toBe(false)

    writeFileSync(join(dir, 'next'), 'new')
    renameSync(join(dir, 'next'), path)
    expect(changed()).toBe(true)
  })

  it('reads a missing file as unchanged', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'install-watch-')), 'gone')
    expect(installChanged(path)()).toBe(false)
  })
})
