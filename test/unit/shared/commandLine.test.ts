import { describe, expect, it } from 'vitest'
import { commandRoot, rootedCommand } from '../../../src/shared/commandLine.ts'
import { singleQuoted } from '../../../src/shared/shellQuoting.ts'

describe('commandRoot', () => {
  it('is the cwd itself for a local workspace', () => {
    expect(commandRoot(null, '/Users/me/code/thing')).toBe('/Users/me/code/thing')
  })

  it('translates a remote workspace bridge cwd to its VM-side path', () => {
    expect(commandRoot('orb -m dev-vm', '/Users/me/OrbStack/dev-vm/srv/app')).toBe('/srv/app')
  })

  it('falls back to the cwd when a remote workspace path is not a bridge path', () => {
    expect(commandRoot('orb -m dev-vm', '/Users/me/code/thing')).toBe('/Users/me/code/thing')
  })
})

describe('rootedCommand', () => {
  it('wraps the command in a cd-scoped subshell', () => {
    expect(rootedCommand('make build', '/srv/app')).toBe("( cd '/srv/app' && make build )")
  })

  it('passes the root through singleQuoted', () => {
    expect(rootedCommand('echo hi', "/Users/me/o'brien")).toBe(`( cd ${singleQuoted("/Users/me/o'brien")} && echo hi )`)
  })
})
