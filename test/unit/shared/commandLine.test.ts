import { describe, expect, it } from 'vitest'
import { commandRoot, rootedCommand } from '../../../src/shared/commandLine.ts'

describe('commandRoot', () => {
  it.each([
    ['is the cwd itself for a local workspace', null, '/Users/me/code/thing', '/Users/me/code/thing'],
    ['translates a remote workspace bridge cwd to its VM-side path', 'orb -m dev-vm', '/Users/me/OrbStack/dev-vm/srv/app', '/srv/app'],
    ['falls back to the cwd when a remote workspace path is not a bridge path', 'orb -m dev-vm', '/Users/me/code/thing', '/Users/me/code/thing'],
  ])('%s', (_name, remote, cwd, expected) => {
    expect(commandRoot(remote, cwd)).toBe(expected)
  })
})

describe('rootedCommand', () => {
  it('wraps the command in a subshell that cds to the quoted root', () => {
    expect(rootedCommand('make build', "/Users/me/o'brien")).toBe("( cd '/Users/me/o'\\''brien' && make build )")
  })
})
