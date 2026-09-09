import { describe, expect, it } from 'vitest'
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
