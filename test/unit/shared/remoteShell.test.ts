import { describe, expect, it } from 'vitest'
import { bridgeRoot, rooted, script, vmCommand, vmWorkspaceRoot } from '../../../src/shared/remoteShell.ts'

// MUTATION: a bridgeRoot that returned the input path instead of null for a non-bridge path would
// read as "ready" downstream — the whole reason the function exists.
describe('vmWorkspaceRoot and bridgeRoot', () => {
  it.each([
    ['a path inside the bridge', '/Users/me/OrbStack/dev-vm/srv/app', '/srv/app', '/Users/me/OrbStack/dev-vm'],
    ['the bridge root itself', '/Users/me/OrbStack/dev-vm', '/', '/Users/me/OrbStack/dev-vm'],
    ['a path that is not a bridge path', '/Users/me/code/thing', null, null],
  ])('read %s', (_name, path, vmRoot, bridge) => {
    expect([vmWorkspaceRoot(path), bridgeRoot(path)]).toEqual([vmRoot, bridge])
  })
})

describe('script', () => {
  it('wraps the body as a single-quoted sh -c argument', () => {
    expect(script('echo hi', 'orb -m dev-vm')).toBe("orb -m dev-vm sh -c 'echo hi'")
  })
})

describe('rooted', () => {
  it('builds the cd + exec script, matching the ported case', () => {
    expect(rooted('"${SHELL:-/bin/sh}" -l', 'orb -m dev-vm', '/home/x/proj')).toBe(
      "orb -m dev-vm sh -c 'cd '\\''/home/x/proj'\\'' && exec \"${SHELL:-/bin/sh}\" -l'",
    )
  })
})

describe('vmCommand', () => {
  it('roots the command at the translated path for a bridge path', () => {
    expect(vmCommand('gh pr list', 'orb -m dev-vm', '/Users/x/OrbStack/dev-vm/srv/app')).toBe(
      "orb -m dev-vm sh -c 'cd '\\''/srv/app'\\'' && exec gh pr list'",
    )
  })

  // MUTATION: rooting a non-bridge path would `cd` to the Mac-side path, which does not exist in
  // the VM, so the command would fail instead of landing visibly in the VM user's home.
  it('puts the prefix on bare for a path that is not a bridge path', () => {
    expect(vmCommand('gh pr list', 'orb -m dev-vm', '/Users/x/code/thing')).toBe('orb -m dev-vm gh pr list')
  })
})
