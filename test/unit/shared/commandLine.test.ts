import { describe, expect, it } from 'vitest'
import { commandRoot, rootedCommand } from '../../../src/shared/commandLine.ts'

describe('commandRoot', () => {
  it('is the cwd itself for a local workspace', () => {
    expect(commandRoot(null, '/Users/adi/code/thing')).toBe('/Users/adi/code/thing')
  })

  it('translates a remote workspace bridge cwd to its VM-side path', () => {
    expect(commandRoot('orb -m dev-vm', '/Users/adi/OrbStack/dev-vm/srv/app')).toBe('/srv/app')
  })

  it('falls back to the cwd when a remote workspace path is not a bridge path', () => {
    expect(commandRoot('orb -m dev-vm', '/Users/adi/code/thing')).toBe('/Users/adi/code/thing')
  })
})

describe('rootedCommand', () => {
  it('wraps the command in a cd-scoped subshell', () => {
    expect(rootedCommand('make build', '/srv/app')).toBe("( cd '/srv/app' && make build )")
  })

  it('single-quotes a root containing a single quote', () => {
    expect(rootedCommand('echo hi', "/Users/adi/o'brien")).toBe("( cd '/Users/adi/o'\\''brien' && echo hi )")
  })
})
