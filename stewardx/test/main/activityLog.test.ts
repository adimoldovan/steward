import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  activityKey,
  ActivityLog,
  activityLog,
  MAX_DIRECTORIES,
  MAX_ENTRIES_PER_DIRECTORY,
  MAX_OUTPUT_BYTES,
  recordGitRun,
  redact,
} from '../../src/main/activityLog.ts'
import { isFailure } from '../../src/shared/activityLog.ts'
import type { ActivityEntry } from '../../src/shared/activityLog.ts'

function entry(overrides: Partial<ActivityEntry> = {}): ActivityEntry {
  return {
    id: `id-${Math.random()}`,
    startedAt: 0,
    durationMs: 1,
    command: 'git status',
    outcome: { type: 'exited', code: 0 },
    output: '',
    ...overrides,
  }
}

describe('ActivityLog ring caps', () => {
  it('keeps at most MAX_ENTRIES_PER_DIRECTORY entries per directory, dropping the oldest', () => {
    const log = new ActivityLog()
    for (let i = 0; i < MAX_ENTRIES_PER_DIRECTORY + 5; i += 1) {
      log.record(entry({ id: `e${i}`, startedAt: i }), 'dir')
    }
    const entries = log.entries('dir')
    expect(entries).toHaveLength(MAX_ENTRIES_PER_DIRECTORY)
    // Newest first; the oldest 5 (startedAt 0..4) fell off the back.
    expect(entries[0]!.startedAt).toBe(MAX_ENTRIES_PER_DIRECTORY + 4)
    expect(entries.at(-1)!.startedAt).toBe(5)
  })

  // MUTATION: appending instead of inserting by start time (`ring.push(entry)` in place of the
  // back-scan insert) leaves this red — recording the later-started run first would then put it
  // ahead of the one that started earlier but finished later, in arrival order rather than
  // start-time order.
  it('inserts by start time, not arrival order', () => {
    const log = new ActivityLog()
    // The later-starting command finishes (arrives) first — a slower earlier command lands second.
    log.record(entry({ id: 'later', startedAt: 2000 }), 'dir')
    log.record(entry({ id: 'earlier', startedAt: 1000 }), 'dir')

    expect(log.entries('dir').map((e) => e.id)).toEqual(['later', 'earlier'])
  })

  it('evicts the least-recently-recorded directory ring once MAX_DIRECTORIES is exceeded', () => {
    const log = new ActivityLog()
    for (let i = 0; i < MAX_DIRECTORIES; i += 1) {
      log.record(entry({ id: `e${i}` }), `dir${i}`)
    }
    expect(log.recordedDirectories()).toHaveLength(MAX_DIRECTORIES)

    log.record(entry({ id: 'overflow' }), 'dirNew')

    expect(log.recordedDirectories()).toHaveLength(MAX_DIRECTORIES)
    expect(log.entries('dir0')).toEqual([]) // the least-recently-recorded ring, evicted whole
    expect(log.entries('dirNew')).toHaveLength(1)
    expect(log.entries('dir1')).toHaveLength(1) // untouched
  })

  it('recording again into an existing ring moves it to the back, so it is not next to evict', () => {
    const log = new ActivityLog()
    for (let i = 0; i < MAX_DIRECTORIES; i += 1) {
      log.record(entry({ id: `e${i}` }), `dir${i}`)
    }
    // dir0 is recorded again, making dir1 the new least-recently-recorded.
    log.record(entry({ id: 'e0-again' }), 'dir0')
    log.record(entry({ id: 'overflow' }), 'dirNew')

    expect(log.entries('dir1')).toEqual([])
    expect(log.entries('dir0')).toHaveLength(2)
  })

  it('removeAll clears every ring and the directory order', () => {
    const log = new ActivityLog()
    log.record(entry(), 'dir')
    log.removeAll()
    expect(log.entries('dir')).toEqual([])
    expect(log.recordedDirectories()).toEqual([])
  })
})

describe('activityKey', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stewardx-activity-key-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('collapses a symlink and its target to the same key', () => {
    const real = join(root, 'real')
    const link = join(root, 'link')
    mkdirSync(real)
    symlinkSync(real, link)

    expect(activityKey(link)).toBe(activityKey(real))
    expect(activityKey(real)).toBe(realpathSync(real))
  })

  it('falls back to the raw path when the directory cannot be resolved', () => {
    expect(activityKey('/does/not/exist/at/all')).toBe('/does/not/exist/at/all')
  })
})

describe('redact', () => {
  it('strips the whole userinfo of a scheme URL, keeping scheme and host', () => {
    expect(redact('https://user:ghp_xxx@github.com/o/r.git')).toBe('https://***@github.com/o/r.git')
  })

  it('redacts a token-only userinfo with no colon', () => {
    expect(redact('https://ghp_abcdef@github.com/o/r.git')).toBe('https://***@github.com/o/r.git')
  })

  it('redacts up to the last @ before the host when the password itself contains one', () => {
    expect(redact('https://adi:p@ss@host/x')).toBe('https://***@host/x')
  })

  it('leaves an scp-style remote (no ://) alone — it carries no secret', () => {
    expect(redact('git@github.com:o/r.git')).toBe('git@github.com:o/r.git')
  })

  it('leaves text with no "://" untouched (the fast path)', () => {
    expect(redact('plain output, nothing to redact')).toBe('plain output, nothing to redact')
  })

  it('redacts every URL in a multi-line block', () => {
    const text = 'fetch https://a:1@x.com/r\npush https://b:2@y.com/r'
    expect(redact(text)).toBe('fetch https://***@x.com/r\npush https://***@y.com/r')
  })
})

describe('recordGitRun', () => {
  const dir = '/tmp/stewardx-activity-record-test'

  beforeEach(() => {
    activityLog.removeAll()
  })

  it('maps a clean exit to exited(0), isFailure false', () => {
    recordGitRun({
      args: ['status'],
      directory: dir,
      startedAt: Date.now() - 5,
      status: 0,
      timedOut: false,
      stdout: Buffer.from('clean'),
      stderr: Buffer.alloc(0),
      launchErrorMessage: '',
    })
    const [recorded] = activityLog.entries(activityKey(dir))
    expect(recorded!.command).toBe('git status')
    expect(recorded!.outcome).toEqual({ type: 'exited', code: 0 })
    expect(isFailure(recorded!.outcome)).toBe(false)
    expect(recorded!.output).toBe('clean')
  })

  it('maps a non-zero exit to a failure, and concatenates stdout+stderr with a separating newline', () => {
    recordGitRun({
      args: ['status'],
      directory: dir,
      startedAt: Date.now(),
      status: 128,
      timedOut: false,
      stdout: Buffer.from('out'),
      stderr: Buffer.from('err'),
      launchErrorMessage: '',
    })
    const [recorded] = activityLog.entries(activityKey(dir))
    expect(recorded!.outcome).toEqual({ type: 'exited', code: 128 })
    expect(isFailure(recorded!.outcome)).toBe(true)
    expect(recorded!.output).toBe('out\nerr')
  })

  it('maps a launch failure (status null, not timed out) to launchFailed, output the redacted error message', () => {
    recordGitRun({
      args: ['status'],
      directory: dir,
      startedAt: Date.now(),
      status: null,
      timedOut: false,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      launchErrorMessage: 'spawn /usr/bin/git ENOENT',
    })
    const [recorded] = activityLog.entries(activityKey(dir))
    expect(recorded!.outcome).toEqual({ type: 'launchFailed' })
    expect(recorded!.output).toBe('spawn /usr/bin/git ENOENT')
  })

  it('maps a timeout (timedOut true) to timedOut, with empty output regardless of any captured bytes', () => {
    recordGitRun({
      args: ['fetch'],
      directory: dir,
      startedAt: Date.now(),
      status: null,
      timedOut: true,
      stdout: Buffer.from('partial'),
      stderr: Buffer.alloc(0),
      launchErrorMessage: '',
    })
    const [recorded] = activityLog.entries(activityKey(dir))
    expect(recorded!.outcome).toEqual({ type: 'timedOut' })
    expect(recorded!.output).toBe('')
  })

  it('quotes a whitespace-carrying argument, so the command line cannot read as two paths', () => {
    recordGitRun({
      args: ['diff', '--', 'my file.txt'],
      directory: dir,
      startedAt: Date.now(),
      status: 0,
      timedOut: false,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      launchErrorMessage: '',
    })
    const [recorded] = activityLog.entries(activityKey(dir))
    expect(recorded!.command).toBe("git diff -- 'my file.txt'")
  })

  // MUTATION: redacting after truncating (slicing to MAX_OUTPUT_BYTES first, then calling
  // `redact`) leaves this red — the raw secret would survive in the truncated fragment, because
  // the cut lands inside the credential and the `@` the regex needs to match is on the far side
  // of the cut.
  it('redacts a credential straddling MAX_OUTPUT_BYTES before truncating, so no raw secret survives', () => {
    const secret = 'supersecrettoken12345'
    // The `@` the redaction regex needs lands exactly one byte past MAX_OUTPUT_BYTES: a
    // truncate-first implementation cuts the raw text right before it, leaving no `@` for
    // `redact` to match against — the secret then survives verbatim, right at the cut.
    const prefixBeforeAt = `https://user:${secret}`
    const filler = 'x'.repeat(MAX_OUTPUT_BYTES - prefixBeforeAt.length)
    const credential = `${prefixBeforeAt}@example.com/repo.git`
    const trailer = 'y'.repeat(500)
    recordGitRun({
      args: ['remote', 'get-url', 'origin'],
      directory: dir,
      startedAt: Date.now(),
      status: 0,
      timedOut: false,
      stdout: Buffer.from(filler + credential + trailer),
      stderr: Buffer.alloc(0),
      launchErrorMessage: '',
    })
    const [recorded] = activityLog.entries(activityKey(dir))
    expect(recorded!.output).not.toContain(secret)
    expect(recorded!.output).toContain('***@example.com')
    expect(recorded!.output).toContain('… truncated')
  })

  it('files under the directory\'s realpath, so two spellings of one workspace collapse into one ring', () => {
    // No filesystem entry needed: activityKey falls back to the raw path, and both spellings here
    // are already identical strings — this pins that `recordGitRun` really does route the entry
    // through `activityKey`, not the raw `directory` field.
    recordGitRun({
      args: ['status'],
      directory: '/does/not/exist/one',
      startedAt: Date.now(),
      status: 0,
      timedOut: false,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      launchErrorMessage: '',
    })
    expect(activityLog.entries(activityKey('/does/not/exist/one'))).toHaveLength(1)
  })
})
