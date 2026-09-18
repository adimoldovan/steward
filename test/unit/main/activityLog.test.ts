import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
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
  REDACTION_SLACK,
  recordCliRun,
  recordGitRun,
  redact,
} from '../../../src/main/activityLog.ts'
import { isFailure } from '../../../src/shared/activityLog.ts'
import type { ActivityEntry } from '../../../src/shared/activityLog.ts'

function entry(overrides: Partial<ActivityEntry> = {}): ActivityEntry {
  return {
    id: `id-${Math.random()}`,
    startedAt: 0,
    durationMs: 1,
    command: 'git status',
    outcome: { type: 'exited', code: 0 },
    output: '',
    repeats: 1,
    ...overrides,
  }
}

// MUTATION: a test that builds its fixtures from these constants can't catch the constants
// themselves drifting — pin the port's required numbers as literals (survey §1).
describe('cap values (ported from the Swift originals, verbatim)', () => {
  it('caps entries per directory at 200', () => {
    expect(MAX_ENTRIES_PER_DIRECTORY).toBe(200)
  })

  it('caps captured output at 4096 bytes', () => {
    expect(MAX_OUTPUT_BYTES).toBe(4096)
  })

  it('scans 2048 bytes past the output cap for redaction', () => {
    expect(REDACTION_SLACK).toBe(2048)
  })

  it('keeps at most 32 directory rings', () => {
    expect(MAX_DIRECTORIES).toBe(32)
  })
})

describe('ActivityLog ring caps', () => {
  it('keeps at most MAX_ENTRIES_PER_DIRECTORY entries per directory, dropping the oldest', () => {
    const log = new ActivityLog()
    // Distinct commands: coalescing (P6-R55) would otherwise collapse identical clean commands
    // into one row before the cap ever comes into play.
    for (let i = 0; i < MAX_ENTRIES_PER_DIRECTORY + 5; i += 1) {
      log.record(entry({ id: `e${i}`, startedAt: i, command: `git status ${i}` }), 'dir')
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
    // Distinct commands, so coalescing (P6-R55) doesn't merge the two into one row.
    // The later-starting command finishes (arrives) first — a slower earlier command lands second.
    log.record(entry({ id: 'later', startedAt: 2000, command: 'git later' }), 'dir')
    log.record(entry({ id: 'earlier', startedAt: 1000, command: 'git earlier' }), 'dir')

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
    // dir0 is recorded again, making dir1 the new least-recently-recorded. A distinct command
    // keeps this a second row rather than coalescing (P6-R55) into the first.
    log.record(entry({ id: 'e0-again', command: 'git status again' }), 'dir0')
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

// P6-R55: a watcher-driven `git status` re-runs every 150-200ms, and without coalescing the ring
// fills with identical clean rows and evicts everything the reader opened the pane to see.
describe('ActivityLog coalescing of repeated clean commands', () => {
  it('coalesces three identical clean runs into one row, carrying the latest run\'s fields', () => {
    const log = new ActivityLog()
    log.record(entry({ id: 'first', startedAt: 1, durationMs: 10, output: 'first' }), 'dir')
    log.record(entry({ id: 'second', startedAt: 2, durationMs: 20, output: 'second' }), 'dir')
    log.record(entry({ id: 'third', startedAt: 3, durationMs: 30, output: 'third' }), 'dir')

    const entries = log.entries('dir')
    expect(entries).toHaveLength(1)
    const [merged] = entries
    // The first run's id survives the merge — it's the pane's per-row disclosure key.
    expect(merged!.id).toBe('first')
    expect(merged!.repeats).toBe(3)
    expect(merged!.startedAt).toBe(3)
    expect(merged!.durationMs).toBe(30)
    expect(merged!.output).toBe('third')
  })

  // Arrival order is not start order: a slow, earlier run can land after a faster, later one. The
  // merge must keep the actually-newer run's fields rather than whichever just arrived, or a
  // late-arriving but chronologically older run would drag the row's timestamp backwards.
  it('a merge keeps the newer run\'s fields even when the older run arrives second', () => {
    const log = new ActivityLog()
    log.record(entry({ id: 'first', startedAt: 5, durationMs: 50, output: 'first' }), 'dir')
    log.record(entry({ id: 'second', startedAt: 2, durationMs: 20, output: 'second' }), 'dir')

    const entries = log.entries('dir')
    expect(entries).toHaveLength(1)
    const [merged] = entries
    expect(merged!.id).toBe('first')
    expect(merged!.repeats).toBe(2)
    expect(merged!.startedAt).toBe(5)
    expect(merged!.durationMs).toBe(50)
    expect(merged!.output).toBe('first')
  })

  // A failing run recorded between two clean ones must stand on its own row rather than merging
  // into the clean one — a transient red must never be swallowed by the green runs around it.
  it('a failing run of the same command produces its own entry and does not change the clean row\'s repeats', () => {
    const log = new ActivityLog()
    log.record(entry({ id: 'clean1', startedAt: 1 }), 'dir')
    log.record(entry({ id: 'fail1', startedAt: 2, outcome: { type: 'exited', code: 1 } }), 'dir')
    log.record(entry({ id: 'clean2', startedAt: 3 }), 'dir')

    const entries = log.entries('dir')
    expect(entries).toHaveLength(2)
    const cleanRow = entries.find((candidate) => !isFailure(candidate.outcome))
    expect(cleanRow!.id).toBe('clean1')
    expect(cleanRow!.repeats).toBe(2)
    const failRow = entries.find((candidate) => isFailure(candidate.outcome))
    expect(failRow!.id).toBe('fail1')
    expect(failRow!.repeats).toBe(1)
    // Newest first: the merged clean row's startedAt (3, from clean2) sorts ahead of the
    // failure's (2) — pinning that the merge re-inserts at the newer entry's chronological
    // position rather than staying put at the row it replaced.
    expect(entries.map((candidate) => candidate.id)).toEqual(['clean1', 'fail1'])
  })

  it('two identical failures stay two entries', () => {
    const log = new ActivityLog()
    log.record(entry({ id: 'fail1', startedAt: 1, outcome: { type: 'exited', code: 1 } }), 'dir')
    log.record(entry({ id: 'fail2', startedAt: 2, outcome: { type: 'exited', code: 1 } }), 'dir')

    expect(log.entries('dir')).toHaveLength(2)
  })

  it('two different commands never coalesce with each other', () => {
    const log = new ActivityLog()
    log.record(entry({ id: 'a', startedAt: 1, command: 'git status' }), 'dir')
    log.record(entry({ id: 'b', startedAt: 2, command: 'git fetch' }), 'dir')

    expect(log.entries('dir')).toHaveLength(2)
  })

  it('the same command recorded in two different directories stays two rings, one entry each', () => {
    const log = new ActivityLog()
    log.record(entry({ id: 'a' }), 'dirA')
    log.record(entry({ id: 'b' }), 'dirB')

    expect(log.entries('dirA')).toHaveLength(1)
    expect(log.entries('dirB')).toHaveLength(1)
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

  it('collapses a symlink and its target to the same key', async () => {
    const real = join(root, 'real')
    const link = join(root, 'link')
    mkdirSync(real)
    symlinkSync(real, link)

    expect(await activityKey(link)).toBe(await activityKey(real))
    expect(await activityKey(real)).toBe(realpathSync(real))
  })

  it('falls back to the raw path when the directory cannot be resolved', async () => {
    expect(await activityKey('/does/not/exist/at/all')).toBe('/does/not/exist/at/all')
  })

  it('caches a successful resolution, so a symlink re-pointed afterward still answers the first target', async () => {
    const link = join(root, 'link')
    const first = join(root, 'first')
    const second = join(root, 'second')
    mkdirSync(first)
    mkdirSync(second)
    symlinkSync(first, link)

    const resolved = await activityKey(link)
    expect(resolved).toBe(realpathSync(first))

    rmSync(link)
    symlinkSync(second, link)

    expect(await activityKey(link)).toBe(resolved)
  })

  it('does not cache a failed resolution, so a directory created later resolves on the next call', async () => {
    const missing = join(root, 'not-yet')

    expect(await activityKey(missing)).toBe(missing)

    mkdirSync(missing)

    expect(await activityKey(missing)).toBe(realpathSync(missing))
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

  // MUTATION: widening the userinfo class from `[^/\s]*@` to `[^\s]*@` leaves this red — it would
  // then reach across the path's `/` to a later, unrelated `@` and redact from the scheme through
  // to it, turning this plain URL into `https://***@abc`.
  it('leaves a URL with no userinfo alone, even one with a stray @ past a /', () => {
    expect(redact('https://github.com/org/repo.git@abc')).toBe('https://github.com/org/repo.git@abc')
  })

  // MUTATION: same widening — a `/` before the `@` is not valid userinfo, so this must stay
  // untouched; the wide class would redact through to `host.com`.
  it('does not treat a / before @ as part of the userinfo', () => {
    expect(redact('https://a/b@host.com/path')).toBe('https://a/b@host.com/path')
  })
})

describe('the recorded command line', () => {
  const dir = '/tmp/stewardx-activity-redact-test'
  const run = { directory: dir, startedAt: Date.now(), status: 0, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), launchErrorMessage: '' }

  beforeEach(() => {
    activityLog.removeAll()
  })

  it('redacts a credential in a git argv and in a CLI command line before either is shown', async () => {
    const key = await activityKey(dir)
    recordGitRun({ ...run, args: ['clone', 'https://adi:ghp_secret@github.com/o/r.git'] }, key)
    recordCliRun({ ...run, commandLine: 'gh repo clone https://ghp_secret@github.com/o/r' }, key)
    const commands = activityLog.entries(key).map((recorded) => recorded.command)
    expect(commands.sort()).toEqual(['gh repo clone https://***@github.com/o/r', 'git clone https://***@github.com/o/r.git'])
  })
})

describe('recordGitRun', () => {
  const dir = '/tmp/stewardx-activity-record-test'

  beforeEach(() => {
    activityLog.removeAll()
  })

  it('maps a clean exit to exited(0), isFailure false', async () => {
    recordGitRun(
      {
        args: ['status'],
        directory: dir,
        startedAt: Date.now() - 5,
        status: 0,
        timedOut: false,
        stdout: Buffer.from('clean'),
        stderr: Buffer.alloc(0),
        launchErrorMessage: '',
      },
      await activityKey(dir),
    )
    const [recorded] = activityLog.entries(await activityKey(dir))
    expect(recorded!.command).toBe('git status')
    expect(recorded!.outcome).toEqual({ type: 'exited', code: 0 })
    expect(isFailure(recorded!.outcome)).toBe(false)
    expect(recorded!.output).toBe('clean')
  })

  it('maps a non-zero exit to a failure, and concatenates stdout+stderr with a separating newline', async () => {
    recordGitRun(
      {
        args: ['status'],
        directory: dir,
        startedAt: Date.now(),
        status: 128,
        timedOut: false,
        stdout: Buffer.from('out'),
        stderr: Buffer.from('err'),
        launchErrorMessage: '',
      },
      await activityKey(dir),
    )
    const [recorded] = activityLog.entries(await activityKey(dir))
    expect(recorded!.outcome).toEqual({ type: 'exited', code: 128 })
    expect(isFailure(recorded!.outcome)).toBe(true)
    expect(recorded!.output).toBe('out\nerr')
  })

  // MUTATION: always joining with '\n' regardless of whether stdout already ends in one (dropping
  // the `data[data.length - 1] !== 0x0a` guard) leaves this red — it would double the newline
  // instead of concatenating directly.
  it('does not add a second newline when stdout already ends with one', async () => {
    recordGitRun(
      {
        args: ['status'],
        directory: dir,
        startedAt: Date.now(),
        status: 128,
        timedOut: false,
        stdout: Buffer.from('out\n'),
        stderr: Buffer.from('err'),
        launchErrorMessage: '',
      },
      await activityKey(dir),
    )
    const [recorded] = activityLog.entries(await activityKey(dir))
    expect(recorded!.output).toBe('out\nerr')
  })

  it('maps a launch failure (status null, not timed out) to launchFailed, output the redacted error message', async () => {
    recordGitRun(
      {
        args: ['status'],
        directory: dir,
        startedAt: Date.now(),
        status: null,
        timedOut: false,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        launchErrorMessage: 'spawn /usr/bin/git ENOENT',
      },
      await activityKey(dir),
    )
    const [recorded] = activityLog.entries(await activityKey(dir))
    expect(recorded!.outcome).toEqual({ type: 'launchFailed' })
    expect(recorded!.output).toBe('spawn /usr/bin/git ENOENT')
  })

  it('maps a timeout (timedOut true) to timedOut, with empty output regardless of any captured bytes', async () => {
    recordGitRun(
      {
        args: ['fetch'],
        directory: dir,
        startedAt: Date.now(),
        status: null,
        timedOut: true,
        stdout: Buffer.from('partial'),
        stderr: Buffer.alloc(0),
        launchErrorMessage: '',
      },
      await activityKey(dir),
    )
    const [recorded] = activityLog.entries(await activityKey(dir))
    expect(recorded!.outcome).toEqual({ type: 'timedOut' })
    expect(recorded!.output).toBe('')
  })

  it('quotes a whitespace-carrying argument, so the command line cannot read as two paths', async () => {
    recordGitRun(
      {
        args: ['diff', '--', 'my file.txt'],
        directory: dir,
        startedAt: Date.now(),
        status: 0,
        timedOut: false,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        launchErrorMessage: '',
      },
      await activityKey(dir),
    )
    const [recorded] = activityLog.entries(await activityKey(dir))
    expect(recorded!.command).toBe("git diff -- 'my file.txt'")
  })

  // MUTATION: dropping `arg.length === 0 ||` leaves this red — an empty argument would render as
  // nothing at all, collapsing `git commit -m ''` into `git commit -m`, which reads as one fewer
  // argument than what actually ran.
  it('quotes an empty-string argument, so it does not vanish from the command line', async () => {
    recordGitRun(
      {
        args: ['commit', '-m', ''],
        directory: dir,
        startedAt: Date.now(),
        status: 0,
        timedOut: false,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        launchErrorMessage: '',
      },
      await activityKey(dir),
    )
    const [recorded] = activityLog.entries(await activityKey(dir))
    expect(recorded!.command).toBe("git commit -m ''")
  })

  // MUTATION: redacting after truncating (slicing to MAX_OUTPUT_BYTES first, then calling
  // `redact`) leaves this red — the raw secret would survive in the truncated fragment, because
  // the cut lands inside the credential and the `@` the regex needs to match is on the far side
  // of the cut.
  it('redacts a credential straddling MAX_OUTPUT_BYTES before truncating, so no raw secret survives', async () => {
    const secret = 'supersecrettoken12345'
    // The `@` the redaction regex needs lands exactly one byte past MAX_OUTPUT_BYTES: a
    // truncate-first implementation cuts the raw text right before it, leaving no `@` for
    // `redact` to match against — the secret then survives verbatim, right at the cut.
    const prefixBeforeAt = `https://user:${secret}`
    const filler = 'x'.repeat(MAX_OUTPUT_BYTES - prefixBeforeAt.length)
    const credential = `${prefixBeforeAt}@example.com/repo.git`
    const trailer = 'y'.repeat(500)
    recordGitRun(
      {
        args: ['remote', 'get-url', 'origin'],
        directory: dir,
        startedAt: Date.now(),
        status: 0,
        timedOut: false,
        stdout: Buffer.from(filler + credential + trailer),
        stderr: Buffer.alloc(0),
        launchErrorMessage: '',
      },
      await activityKey(dir),
    )
    const [recorded] = activityLog.entries(await activityKey(dir))
    expect(recorded!.output).not.toContain(secret)
    expect(recorded!.output).toContain('***@example.com')
    expect(recorded!.output).toContain('… truncated')
  })

  // MUTATION: always cutting at MAX_OUTPUT_BYTES regardless of how much redaction shrank the
  // scanned window (dropping the `hasUnscannedBytes` compensation) leaves this red — the shown
  // text would run past what redaction ever looked at, since heavy shrinkage inside the scanned
  // window leaves less redacted text than MAX_OUTPUT_BYTES to show honestly.
  it('shortens the display cut by exactly what redaction removed from the scanned window', async () => {
    const credential = `https://user:${'x'.repeat(3000)}@host.com/`
    const filler = 'a'.repeat(7000 - credential.length)
    recordGitRun(
      {
        args: ['remote', 'get-url', 'origin'],
        directory: dir,
        startedAt: Date.now(),
        status: 0,
        timedOut: false,
        stdout: Buffer.from(credential + filler),
        stderr: Buffer.alloc(0),
        launchErrorMessage: '',
      },
      await activityKey(dir),
    )
    const [recorded] = activityLog.entries(await activityKey(dir))
    expect(recorded!.output).toBe(`https://***@host.com/${'a'.repeat(1073)}\n… truncated (7000 bytes)`)
  })

  it('files entries under exactly the key it is given, with no resolution of its own', async () => {
    // recordGitRun no longer resolves the directory itself (P6-R54) — `activityKey` runs
    // concurrently with the spawn, in the caller. This pins that recordGitRun trusts the key it's
    // handed rather than recomputing one from `directory`.
    recordGitRun(
      {
        args: ['status'],
        directory: '/does/not/exist/one',
        startedAt: Date.now(),
        status: 0,
        timedOut: false,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        launchErrorMessage: '',
      },
      'a-caller-supplied-key',
    )
    expect(activityLog.entries('a-caller-supplied-key')).toHaveLength(1)
    expect(activityLog.entries('/does/not/exist/one')).toEqual([])
  })

  it('collapses two genuinely different spellings of one directory — a symlink and its target — into one ring', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stewardx-activity-symlink-'))
    try {
      const real = join(root, 'real')
      const link = join(root, 'link')
      mkdirSync(real)
      symlinkSync(real, link)
      expect(link).not.toBe(real)

      // Distinct commands, so the two recordings stay two rows instead of coalescing (P6-R55) —
      // this test is about the shared key, not the coalescing rule.
      recordGitRun(
        {
          args: ['status'],
          directory: real,
          startedAt: Date.now(),
          status: 0,
          timedOut: false,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          launchErrorMessage: '',
        },
        await activityKey(real),
      )
      recordGitRun(
        {
          args: ['fetch'],
          directory: link,
          startedAt: Date.now(),
          status: 0,
          timedOut: false,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          launchErrorMessage: '',
        },
        await activityKey(link),
      )

      expect(activityLog.entries(await activityKey(real))).toHaveLength(2)
      expect(activityLog.entries(await activityKey(link))).toHaveLength(2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
