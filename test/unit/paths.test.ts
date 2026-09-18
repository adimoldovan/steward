import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { configDir } from '../../src/main/paths'

describe('config paths', () => {
  it('puts config under ~/.config/steward', () => {
    expect(configDir()).toMatch(/\/\.config\/steward$/)
  })

  // It falls back to `homedir()` when the override is unset, and a write that outlives its own
  // test's `afterEach` finds it unset — which is how an `ipc.test.ts` fixture once overwrote a real
  // `~/.config/steward/workspaces.json`. `vitest.config.ts` gives the suite a throwaway HOME so the
  // fallback cannot reach the user's config; this fails if that goes away.
  it('cannot reach a real home directory from a test run', () => {
    expect(configDir().startsWith(tmpdir())).toBe(true)
  })
})

describe('config path overrides', () => {
  afterEach(() => {
    delete process.env.STEWARDX_CONFIG_DIR
  })

  it('prefers STEWARDX_CONFIG_DIR when set', () => {
    process.env.STEWARDX_CONFIG_DIR = '/tmp/fixture-config'
    expect(configDir()).toBe('/tmp/fixture-config')
  })

  it('falls back to the real config dir when the override is empty', () => {
    process.env.STEWARDX_CONFIG_DIR = ''
    expect(configDir()).toMatch(/\/\.config\/steward$/)
  })
})
