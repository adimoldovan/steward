import { describe, expect, it } from 'vitest'
import { bridgeRoot, rooted, script, vmCommand, vmWorkspaceRoot } from '../../../src/shared/remoteShell.ts'

// survey §7
describe('vmWorkspaceRoot', () => {
  it('translates a bridge path to its VM-side path', () => {
    expect(vmWorkspaceRoot('/Users/adi/OrbStack/dev-vm/srv/app')).toBe('/srv/app')
  })

  it('translates a bridge path with a different user and machine', () => {
    expect(vmWorkspaceRoot('/Users/x/OrbStack/dev-vm/home/x/proj')).toBe('/home/x/proj')
  })

  it('translates the bridge root itself to /', () => {
    expect(vmWorkspaceRoot('/Users/adi/OrbStack/dev-vm')).toBe('/')
  })

  it('returns null for a path that is not a bridge path', () => {
    expect(vmWorkspaceRoot('/Users/adi/code/thing')).toBeNull()
  })
})

describe('bridgeRoot', () => {
  it('extracts the bridge prefix, dropping everything past the machine name', () => {
    expect(bridgeRoot('/Users/adi/OrbStack/dev-vm/srv/app')).toBe('/Users/adi/OrbStack/dev-vm')
  })

  it('extracts the bridge prefix for a different user and machine', () => {
    expect(bridgeRoot('/Users/x/OrbStack/dev-vm/home/x/proj')).toBe('/Users/x/OrbStack/dev-vm')
  })

  it('returns the bridge root itself unchanged when the path names no deeper VM path', () => {
    expect(bridgeRoot('/Users/adi/OrbStack/dev-vm')).toBe('/Users/adi/OrbStack/dev-vm')
  })

  // MUTATION: returning the input path instead of null here is indistinguishable from the "not a
  // bridge path" case reading as "ready" downstream — the whole reason this function exists.
  it('returns null for a path that is not a bridge path', () => {
    expect(bridgeRoot('/Users/adi/code/thing')).toBeNull()
  })
})

describe('script', () => {
  it('wraps the body as a single-quoted sh -c argument', () => {
    expect(script('echo hi', 'orb -m dev-vm')).toBe("orb -m dev-vm sh -c 'echo hi'")
  })
})

describe('rooted', () => {
  it('builds the cd + exec script, matching the survey exact case', () => {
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
