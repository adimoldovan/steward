import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hookSettings } from '../../../src/shared/claudeHook.ts'

/**
 * Ports `StewardTests/ClaudeSpaceStoreTests.swift:115-181`: the hook is a shell pipeline, and
 * the only way to prove it behaves is to run the real thing under `/bin/sh -c`.
 */
function hookCommand(root: string): string {
  const parsed = JSON.parse(hookSettings(root)) as {
    hooks: { SessionStart: [{ hooks: [{ command: string }] }] }
  }
  return parsed.hooks.SessionStart[0].hooks[0].command
}

let home: string
let root: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stewardx-hook-'))
  expect(home.startsWith(tmpdir())).toBe(true)
  root = join(home, 'config', 'claude-sessions')
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function runHook(payload: string, spaceID: string | undefined): string | null {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home }
  if (spaceID !== undefined) env.STEWARDX_SPACE_ID = spaceID
  try {
    execFileSync('/bin/sh', ['-c', hookCommand(root)], { input: payload, env })
  } catch (error) {
    // The hook's first clause exits before anything reads stdin, so with no `STEWARDX_SPACE_ID`
    // this write is racing a pipe that is already closing. Losing that race is the shell behaving
    // exactly as the test below demands, not a failure. How often it loses is a matter of load:
    // twice in a hundred runs on an idle Linux box, near half of them under the contention a
    // runner has. On a Mac it has not been seen to lose at all.
    //
    // `status` has to be read as well as `code`, because `EPIPE` takes the `code` field whatever
    // the shell exited with: tolerating the code alone left "exits 0" asserting nothing, and a
    // hook mutated to exit 7 stayed green on the one platform CI runs. `null` is a signal death,
    // which is not a clean exit either.
    const failed = error as NodeJS.ErrnoException & { status?: number | null }
    if (failed.code !== 'EPIPE' || failed.status !== 0) throw error
  }
  const sidecar = join(root, spaceID ?? '', 'live-session')
  try {
    return readFileSync(sidecar, 'utf8')
  } catch {
    return null
  }
}

describe('the SessionStart hook pipeline', () => {
  it('writes to the root it was built with, not to a path rebuilt from $HOME', () => {
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    expect(runHook(JSON.stringify({ session_id: sid }), 'wt1')).toBe(sid)
    expect(existsSync(join(home, '.config'))).toBe(false)
  })

  it('quotes a root holding a single quote', () => {
    root = join(home, "it's", 'claude-sessions')
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    expect(runHook(JSON.stringify({ session_id: sid }), 'wt1')).toBe(sid)
  })

  it('writes the session_id from a SessionStart payload to the sidecar', () => {
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const payload = JSON.stringify({ session_id: sid, source: 'startup' })
    expect(runHook(payload, 'wt1')).toBe(sid)
  })

  it('extracts session_id, not the different UUID inside transcript_path', () => {
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const other = '99999999-0000-1111-2222-333333333333'
    const payload = JSON.stringify({ transcript_path: `/x/projects/p/${other}.jsonl`, session_id: sid })
    expect(runHook(payload, 'wt1')).toBe(sid)
  })

  it('writes nothing and exits 0 when STEWARDX_SPACE_ID is unset', () => {
    const payload = JSON.stringify({ session_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' })
    expect(runHook(payload, undefined)).toBeNull()
  })

  it('writes nothing when the payload has no session_id', () => {
    const payload = JSON.stringify({ source: 'startup', cwd: '/x' })
    expect(runHook(payload, 'wt1')).toBeNull()
  })
})
