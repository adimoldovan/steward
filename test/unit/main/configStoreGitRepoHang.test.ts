import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Final review Important 2: readWorkspaces used to gate its return on a Promise.all of a
// stat() per workspace, untimed. A path on a dead mount or a VM that isn't up never rejects
// or resolves, so the whole sidebar hung. `stat` is mocked here to never settle for any
// `.git` lookup, reproducing that dead-mount case without touching the real filesystem.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    stat: (path: string) => (String(path).endsWith('.git') ? new Promise(() => {}) : actual.stat(path)),
  }
})

const { readWorkspaces } = await import('../../../src/main/configStore.ts')

let root: string
let stewardDir: string
let stewardxDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stewardx-configstore-hang-'))
  stewardDir = join(root, 'steward')
  stewardxDir = join(root, 'stewardx')
  await mkdir(stewardDir, { recursive: true })
  await mkdir(stewardxDir, { recursive: true })
  process.env.STEWARDX_STEWARD_CONFIG_DIR = stewardDir
  process.env.STEWARDX_CONFIG_DIR = stewardxDir
})

afterEach(async () => {
  delete process.env.STEWARDX_STEWARD_CONFIG_DIR
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(root, { recursive: true, force: true })
})

describe('readWorkspaces (Important 2 regression)', () => {
  it('resolves the workspace list even when the git-repo stat never settles', async () => {
    await writeFile(
      join(stewardxDir, 'workspaces.json'),
      JSON.stringify({ workspaces: [{ id: 'a', name: 'Stuck', path: join(stewardxDir, 'stuck') }] }),
    )

    const result = await Promise.race([
      readWorkspaces(),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 200)),
    ])

    expect(result).not.toBe('timeout')
    expect(result).toEqual({ ok: true, workspaces: [expect.objectContaining({ id: 'a' })] })
  })
})
