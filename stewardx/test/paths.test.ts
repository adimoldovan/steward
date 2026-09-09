import { afterEach, describe, expect, it } from 'vitest'
import { configDir, stewardConfigDir } from '../src/main/paths'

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
