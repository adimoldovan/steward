import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { configDir, stewardConfigDir } from '../../src/main/paths'

describe('config paths', () => {
  it('puts StewardX config in its own directory', () => {
    expect(configDir()).toMatch(/\/\.config\/stewardx$/)
  })

  it('knows where the frozen Swift app keeps its config', () => {
    expect(stewardConfigDir()).toMatch(/\/\.config\/steward$/)
  })

  it('never returns the same directory for both apps', () => {
    expect(configDir()).not.toBe(stewardConfigDir())
  })

  // Both fall back to `homedir()` when their override is unset, and a write that outlives its own
  // test's `afterEach` finds it unset — which is how an `ipc.test.ts` fixture once overwrote a real
  // `~/.config/stewardx/workspaces.json`. `vitest.config.ts` gives the suite a throwaway HOME so the
  // fallback cannot reach the user's config; this fails if that goes away.
  it('cannot reach a real home directory from a test run', () => {
    expect(configDir().startsWith(tmpdir())).toBe(true)
    expect(stewardConfigDir().startsWith(tmpdir())).toBe(true)
  })
})

describe('config path overrides', () => {
  afterEach(() => {
    delete process.env.STEWARDX_STEWARD_CONFIG_DIR
    delete process.env.STEWARDX_CONFIG_DIR
  })

  it('stewardConfigDir prefers STEWARDX_STEWARD_CONFIG_DIR when set', () => {
    process.env.STEWARDX_STEWARD_CONFIG_DIR = '/tmp/fixture-steward'
    expect(stewardConfigDir()).toBe('/tmp/fixture-steward')
  })

  it('falls back to the real steward dir when the override is empty', () => {
    process.env.STEWARDX_STEWARD_CONFIG_DIR = ''
    expect(stewardConfigDir()).toMatch(/\/\.config\/steward$/)
  })

  it('configDir prefers STEWARDX_CONFIG_DIR when set', () => {
    process.env.STEWARDX_CONFIG_DIR = '/tmp/fixture-stewardx'
    expect(configDir()).toBe('/tmp/fixture-stewardx')
  })

  it('falls back to the real stewardx dir when the override is empty', () => {
    process.env.STEWARDX_CONFIG_DIR = ''
    expect(configDir()).toMatch(/\/\.config\/stewardx$/)
  })
})
