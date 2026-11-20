import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { archiveCommandLine, archiveFailureMessage } from '../../../src/shared/archiveCommand.ts'

/** `env` stands in for `orb -m <vm>`: a prefix that runs the rest of the line as its command. */
const REMOTE = 'env'
const run = (line: string): string => execFileSync('/bin/sh', ['-c', line], { encoding: 'utf8' })

describe('archiveCommandLine', () => {
  it('runs a local command as typed', () => {
    expect(archiveCommandLine('docker compose down', null, '/Users/me/wt')).toBe('docker compose down')
  })

  it('runs every part of a compound command in a remote workspace on a bridge path', () => {
    // The VM root of this bridge path is `/tmp`, which exists on the test machine.
    const line = archiveCommandLine('echo one && echo two', REMOTE, '/Users/me/OrbStack/vm/tmp')
    expect(run(line)).toBe('one\ntwo\n')
  })

  it('keeps a compound command inside the remote prefix off a bridge path', () => {
    const line = archiveCommandLine('echo one && echo two', REMOTE, '/Users/me/wt')
    expect(line.startsWith(`${REMOTE} sh -c `)).toBe(true)
    expect(run(line)).toBe('one\ntwo\n')
  })
})

describe('archiveFailureMessage', () => {
  const outcome = { status: 0, timedOut: false, stderr: '', stdout: '' }

  it('is null for a clean exit', () => {
    expect(archiveFailureMessage('wt', outcome)).toBeNull()
  })

  it('names the exit status and keeps the last three lines of stderr', () => {
    expect(archiveFailureMessage('wt', { ...outcome, status: 2, stderr: 'a\nb\nc\nd\n' })).toBe(
      'The archive command for wt failed (exit 2).\nb\nc\nd',
    )
  })

  it('falls back to stdout when stderr is blank', () => {
    expect(archiveFailureMessage('wt', { ...outcome, status: 1, stderr: ' \n', stdout: 'out' })).toBe(
      'The archive command for wt failed (exit 1).\nout',
    )
  })

  it('tells a timeout and a failed launch apart', () => {
    expect(archiveFailureMessage('wt', { ...outcome, status: null, timedOut: true })).toBe(
      'The archive command for wt failed (still running after 120 seconds).',
    )
    expect(archiveFailureMessage('wt', { ...outcome, status: null })).toBe(
      "The archive command for wt failed (didn't start).",
    )
  })
})
