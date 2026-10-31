import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  activityKey,
  activityLogPath,
  deleteActivityLog,
  flushActivityLog,
  MAX_LOG_AGE_MS,
  MAX_LOG_BYTES,
  MAX_OUTPUT_BYTES,
  readActivityLog,
  REDACTION_SLACK,
  recordCliRun,
  recordGitRun,
  pruneActivityLogs,
  redact,
  resetActivityMemory,
  type GitRunRecord,
} from '../../../src/main/activityLog.ts'

// MUTATION: a test that builds its fixtures from these constants can't catch the constants
// themselves drifting — pin the required numbers as literals.
describe('cap values', () => {
  it('caps captured output at 4096 bytes', () => {
    expect(MAX_OUTPUT_BYTES).toBe(4096)
  })

  it('scans 2048 bytes past the output cap for redaction', () => {
    expect(REDACTION_SLACK).toBe(2048)
  })

  it('trims a log past 2 MiB', () => {
    expect(MAX_LOG_BYTES).toBe(2 * 1024 * 1024)
  })

  it('prunes a log unwritten for 30 days', () => {
    expect(MAX_LOG_AGE_MS).toBe(30 * 24 * 60 * 60 * 1000)
  })
})

describe('activityKey', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'steward-activity-key-'))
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


describe('the log file', () => {
  let configRoot: string
  const previousConfigDir = process.env.STEWARD_CONFIG_DIR
  const key = '/work/project'

  function git(overrides: Partial<GitRunRecord> = {}): GitRunRecord {
    return {
      args: ['status'],
      directory: key,
      startedAt: new Date(2026, 0, 1, 9, 5, 3).getTime(),
      status: 0,
      timedOut: false,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      launchErrorMessage: '',
      ...overrides,
    }
  }

  async function logOf(recordKey = key): Promise<string> {
    await flushActivityLog()
    return readActivityLog(recordKey)
  }

  beforeEach(() => {
    configRoot = mkdtempSync(join(tmpdir(), 'steward-activity-log-'))
    process.env.STEWARD_CONFIG_DIR = configRoot
    resetActivityMemory()
  })

  afterEach(async () => {
    await flushActivityLog()
    if (previousConfigDir === undefined) delete process.env.STEWARD_CONFIG_DIR
    else process.env.STEWARD_CONFIG_DIR = previousConfigDir
    await rm(configRoot, { recursive: true, force: true })
  })

  it('lives under the config directory, named for the folder, distinct per key', () => {
    expect(activityLogPath('/work/my project')).toMatch(new RegExp(`^${configRoot}/activity/my_project-[0-9a-f]{8}\\.log$`))
    expect(activityLogPath('/a/project')).not.toBe(activityLogPath('/b/project'))
  })

  it('reads as empty before anything ran', async () => {
    expect(await logOf()).toBe('')
  })

  it('writes the time, outcome, whole command and output of a clean run', async () => {
    recordGitRun(git({ stdout: Buffer.from('clean') }), key)
    expect(await logOf()).toMatch(/^── 2026-01-01 09:05:03 · ok · [\d.]+m?s\n\$ git status\nclean\n\n$/)
  })

  it('appends, oldest first', async () => {
    recordGitRun(git({ args: ['fetch'] }), key)
    recordGitRun(git({ args: ['pull'] }), key)
    const log = await logOf()
    expect(log.indexOf('$ git fetch')).toBeLessThan(log.indexOf('$ git pull'))
  })

  it('writes the full CLI command line, however long', async () => {
    const line = `orb -m dev-vm sh -c '${'x'.repeat(600)}'`
    recordCliRun({ ...git(), commandLine: line }, key)
    expect(await logOf()).toContain(`$ ${line}\n`)
  })

  it('labels a non-zero exit, and joins stdout and stderr with one newline', async () => {
    recordGitRun(git({ status: 128, stdout: Buffer.from('out'), stderr: Buffer.from('err') }), key)
    const log = await logOf()
    expect(log).toContain(' · exit 128 · ')
    expect(log).toContain('$ git status\nout\nerr\n')
  })

  // MUTATION: dropping the `data[data.length - 1] !== 0x0a` guard doubles the newline here.
  it('does not add a second newline when stdout already ends with one', async () => {
    recordGitRun(git({ status: 1, stdout: Buffer.from('out\n'), stderr: Buffer.from('err') }), key)
    expect(await logOf()).toContain('\nout\nerr\n')
  })

  it('labels a launch failure and writes its error, or says it had none', async () => {
    recordGitRun(git({ args: ['a'], status: null, launchErrorMessage: 'spawn /usr/bin/git ENOENT' }), key)
    recordGitRun(git({ args: ['b'], status: null }), key)
    const log = await logOf()
    expect(log).toContain(' · launch failed · ')
    expect(log).toContain('$ git a\nspawn /usr/bin/git ENOENT\n')
    expect(log).toContain('$ git b\n(no error message)\n')
  })

  it('labels a timeout, with no output whatever was captured', async () => {
    recordGitRun(git({ status: null, timedOut: true, stdout: Buffer.from('partial') }), key)
    const log = await logOf()
    expect(log).toContain(' · timed out · ')
    expect(log).toContain('$ git status\n(no output)\n')
  })

  it('quotes a whitespace-carrying or empty argument', async () => {
    recordGitRun(git({ args: ['diff', '--', 'my file.txt'] }), key)
    recordGitRun(git({ args: ['commit', '-m', ''] }), key)
    const log = await logOf()
    expect(log).toContain("$ git diff -- 'my file.txt'\n")
    expect(log).toContain("$ git commit -m ''\n")
  })

  it('redacts a credential in a git argv and in a CLI command line', async () => {
    recordGitRun(git({ args: ['clone', 'https://adi:ghp_secret@github.com/o/r.git'] }), key)
    recordCliRun({ ...git(), commandLine: 'gh repo clone https://ghp_secret@github.com/o/r' }, key)
    const log = await logOf()
    expect(log).not.toContain('ghp_secret')
    expect(log).toContain('$ git clone https://***@github.com/o/r.git\n')
    expect(log).toContain('$ gh repo clone https://***@github.com/o/r\n')
  })

  // MUTATION: truncating before redacting leaves the raw secret right at the cut.
  it('redacts a credential straddling MAX_OUTPUT_BYTES before truncating', async () => {
    const secret = 'supersecrettoken12345'
    const prefixBeforeAt = `https://user:${secret}`
    const filler = 'x'.repeat(MAX_OUTPUT_BYTES - prefixBeforeAt.length)
    recordGitRun(git({ stdout: Buffer.from(`${filler}${prefixBeforeAt}@example.com/repo.git${'y'.repeat(500)}`) }), key)
    const log = await logOf()
    expect(log).not.toContain(secret)
    expect(log).toContain('***@example.com')
    expect(log).toContain('… truncated')
  })

  // MUTATION: dropping the `hasUnscannedBytes` compensation shows text redaction never looked at.
  it('shortens the display cut by exactly what redaction removed from the scanned window', async () => {
    const credential = `https://user:${'x'.repeat(3000)}@host.com/`
    recordGitRun(git({ stdout: Buffer.from(credential + 'a'.repeat(7000 - credential.length)) }), key)
    expect(await logOf()).toContain(`\nhttps://***@host.com/${'a'.repeat(1073)}\n… truncated (7000 bytes)\n`)
  })

  it('writes a repeated clean run once, but writes it again once its output changes', async () => {
    recordGitRun(git({ stdout: Buffer.from('same') }), key)
    recordGitRun(git({ stdout: Buffer.from('same') }), key)
    recordGitRun(git({ stdout: Buffer.from('changed') }), key)
    const log = await logOf()
    expect(log.match(/\$ git status\nsame\n/g)).toHaveLength(1)
    expect(log).toContain('$ git status\nchanged\n')
  })

  it('writes every failure, and the clean run that follows one', async () => {
    recordGitRun(git({ stdout: Buffer.from('same') }), key)
    recordGitRun(git({ status: 1 }), key)
    recordGitRun(git({ status: 1 }), key)
    recordGitRun(git({ stdout: Buffer.from('same') }), key)
    const log = await logOf()
    expect(log.match(/ · exit 1 · /g)).toHaveLength(2)
    expect(log.match(/\$ git status\nsame\n/g)).toHaveLength(2)
  })

  it('keeps one key\'s repeats apart from another\'s', async () => {
    recordGitRun(git(), '/work/a')
    recordGitRun(git(), '/work/b')
    expect(await logOf('/work/a')).toContain('$ git status')
    expect(await logOf('/work/b')).toContain('$ git status')
  })

  it('files under exactly the key it is given, not the record\'s directory', async () => {
    recordGitRun(git({ directory: '/does/not/exist/one' }), 'a-caller-supplied-key')
    expect(await logOf('a-caller-supplied-key')).toContain('$ git status')
    expect(await logOf('/does/not/exist/one')).toBe('')
  })

  it('cuts a log past MAX_LOG_BYTES back to whole entries from its newest half', async () => {
    const path = activityLogPath(key)
    mkdirSync(join(configRoot, 'activity'), { recursive: true })
    const first = `── 2025-01-01 00:00:00 · ok · 1ms\n$ git first\nf\n\n`
    const old = `── 2025-01-01 00:00:00 · ok · 1ms\n$ git old\n${'o'.repeat(MAX_LOG_BYTES)}\n\n`
    const middle = `── 2025-01-01 00:00:01 · ok · 1ms\n$ git middle\nm\n\n`
    await writeFile(path, first + old + middle)
    recordGitRun(git({ args: ['new'] }), key)
    const log = await logOf()
    expect(log.startsWith('── 2025-01-01 00:00:01')).toBe(true)
    expect(Buffer.byteLength(log)).toBeLessThanOrEqual(MAX_LOG_BYTES / 2)
    expect(log).not.toContain('$ git old')
    expect(log).toContain('$ git new\n')
  })

  it('measures the trim in bytes, so a log of multi-byte text drops to about half, not one entry', async () => {
    const entryOf = (i: number): string => `── 2025-01-01 00:00:00 · ok · 1ms\n$ git show ${i}\n${'漢'.repeat(3000)}\n\n`
    let text = ''
    for (let i = 0; Buffer.byteLength(text) <= MAX_LOG_BYTES; i += 1) text += entryOf(i)
    mkdirSync(join(configRoot, 'activity'), { recursive: true })
    await writeFile(activityLogPath(key), text)
    recordGitRun(git({ args: ['new'] }), key)
    const log = await logOf()
    expect(Buffer.byteLength(log)).toBeLessThanOrEqual(MAX_LOG_BYTES / 2)
    expect(log.startsWith('── 2025-01-01')).toBe(true)
    expect(log).toContain('$ git new\n')
  })

  it('cuts only at a whole header, not at a "── " line inside output', async () => {
    const fake = `── not a header\n`.repeat(10)
    const big = `── 2025-01-01 00:00:00 · ok · 1ms\n$ git old\n${'o'.repeat(MAX_LOG_BYTES)}\n${fake}\n`
    const last = `── 2025-01-01 00:00:01 · ok · 1ms\n$ git last\nl\n\n`
    mkdirSync(join(configRoot, 'activity'), { recursive: true })
    await writeFile(activityLogPath(key), big + last)
    recordGitRun(git({ args: ['new'] }), key)
    expect((await logOf()).startsWith('── 2025-01-01 00:00:01')).toBe(true)
  })

  it('writes the folder and the file for their owner only', async () => {
    recordGitRun(git(), key)
    await flushActivityLog()
    expect(statSync(join(configRoot, 'activity')).mode & 0o777).toBe(0o700)
    expect(statSync(activityLogPath(key)).mode & 0o777).toBe(0o600)
  })

  it('a failed write neither throws to the caller nor stops later writes to the same file', async () => {
    writeFileSync(join(configRoot, 'activity'), 'not a folder')
    expect(() => recordGitRun(git({ args: ['first'] }), key)).not.toThrow()
    await flushActivityLog()
    rmSync(join(configRoot, 'activity'))
    recordGitRun(git({ args: ['second'] }), key)
    const log = await logOf()
    expect(log).not.toContain('$ git first')
    expect(log).toContain('$ git second\n')
  })

  it('remembers repeats for the 32 most recently recorded keys, forgetting the least recently used', async () => {
    const same = (k: string): void => recordGitRun(git({ stdout: Buffer.from('same') }), k)
    same('/k0')
    same('/k1')
    same('/k0') // a repeat, skipped, and now the most recently used
    for (let i = 2; i <= 32; i += 1) same(`/k${i}`)
    same('/k0') // remembered: skipped
    same('/k2') // the oldest key still inside the cap: skipped
    same('/k1') // forgotten: written again
    expect((await logOf('/k0')).match(/\nsame\n/g)).toHaveLength(1)
    expect((await logOf('/k2')).match(/\nsame\n/g)).toHaveLength(1)
    expect((await logOf('/k1')).match(/\nsame\n/g)).toHaveLength(2)
  })

  it('writes a repeat again when the first write of it failed', async () => {
    writeFileSync(join(configRoot, 'activity'), 'not a folder')
    recordGitRun(git({ stdout: Buffer.from('same') }), key)
    await flushActivityLog()
    rmSync(join(configRoot, 'activity'))
    recordGitRun(git({ stdout: Buffer.from('same') }), key)
    expect(await logOf()).toContain('$ git status\nsame\n')
  })

  it('keeps a written entry deduped when only the trim fails', async () => {
    const folder = join(configRoot, 'activity')
    mkdirSync(folder, { recursive: true })
    writeFileSync(activityLogPath(key), `── 2025-01-01 00:00:00 · ok · 1ms\n$ git old\n${'o'.repeat(MAX_LOG_BYTES)}\n\n`, { mode: 0o600 })
    // A read-only folder still takes an append to an existing file, but not the trim's temp file.
    chmodSync(folder, 0o500)
    try {
      recordGitRun(git({ stdout: Buffer.from('same') }), key)
      await flushActivityLog()
      recordGitRun(git({ stdout: Buffer.from('same') }), key)
      const log = await logOf()
      expect(log).toContain('$ git old')
      expect(log.match(/\$ git status\nsame\n/g)).toHaveLength(1)
    } finally {
      chmodSync(folder, 0o700)
    }
  })

  it('a read waits for the writes queued before it', async () => {
    recordGitRun(git({ args: ['queued'] }), key)
    expect(await readActivityLog(key)).toContain('$ git queued\n')
  })

  it('collapses a symlink and its target into one file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'steward-activity-symlink-'))
    try {
      const real = join(root, 'real')
      const link = join(root, 'link')
      mkdirSync(real)
      symlinkSync(real, link)
      recordGitRun(git({ args: ['status'], directory: real }), await activityKey(real))
      recordGitRun(git({ args: ['fetch'], directory: link }), await activityKey(link))
      const log = await logOf(await activityKey(link))
      expect(log).toContain('$ git status')
      expect(log).toContain('$ git fetch')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('removing logs', () => {
  let configRoot: string
  const previousConfigDir = process.env.STEWARD_CONFIG_DIR
  const now = new Date(2026, 5, 1).getTime()
  const day = 24 * 60 * 60 * 1000

  beforeEach(() => {
    configRoot = mkdtempSync(join(tmpdir(), 'steward-activity-prune-'))
    process.env.STEWARD_CONFIG_DIR = configRoot
    resetActivityMemory()
  })

  afterEach(async () => {
    await flushActivityLog()
    if (previousConfigDir === undefined) delete process.env.STEWARD_CONFIG_DIR
    else process.env.STEWARD_CONFIG_DIR = previousConfigDir
    await rm(configRoot, { recursive: true, force: true })
  })

  async function fileAged(name: string, ageMs: number): Promise<string> {
    const path = join(configRoot, 'activity', name)
    mkdirSync(join(configRoot, 'activity'), { recursive: true })
    writeFileSync(path, 'x')
    const at = new Date(now - ageMs)
    await utimes(path, at, at)
    return path
  }

  it('deletes a workspace log, with a write still queued for it', async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'steward-activity-gone-')))
    try {
      // Resolved once first, so the delete reaches its `rm` with no I/O wait for the append to finish in.
      const key = await activityKey(directory)
      const record = (args: string[]): GitRunRecord => ({
        args,
        directory,
        startedAt: now,
        status: 0,
        timedOut: false,
        stdout: Buffer.from('clean'),
        stderr: Buffer.alloc(0),
        launchErrorMessage: '',
      })
      recordGitRun(record(['status']), key)
      await flushActivityLog()
      expect(existsSync(activityLogPath(key))).toBe(true)

      recordGitRun(record(['fetch']), key)
      await deleteActivityLog(directory)
      await flushActivityLog()
      expect(existsSync(activityLogPath(key))).toBe(false)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('is no error when the log does not exist', async () => {
    await expect(deleteActivityLog('/work/never')).resolves.toBeUndefined()
  })

  it('prunes logs and trim leftovers older than 30 days, and keeps the rest', async () => {
    const oldLog = await fileAged('old-1.log', 31 * day)
    const oldTemp = await fileAged('old-1.log.1.abc.tmp', 31 * day)
    const freshLog = await fileAged('fresh-2.log', 29 * day)
    const freshTemp = await fileAged('fresh-2.log.1.abc.tmp', 29 * day)
    const other = await fileAged('notes.txt', 90 * day)

    await pruneActivityLogs(now)

    expect(existsSync(oldLog)).toBe(false)
    expect(existsSync(oldTemp)).toBe(false)
    expect(existsSync(freshLog)).toBe(true)
    expect(existsSync(freshTemp)).toBe(true)
    expect(existsSync(other)).toBe(true)
  })

  it('keeps an old log that gets an entry while the prune runs', async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'steward-activity-busy-')))
    try {
      const key = await activityKey(directory)
      const path = activityLogPath(key)
      mkdirSync(join(configRoot, 'activity'), { recursive: true })
      writeFileSync(path, 'old entry\n')
      const old = new Date(Date.now() - 31 * day)
      await utimes(path, old, old)

      const pruned = pruneActivityLogs(Date.now())
      recordGitRun(
        {
          args: ['status'],
          directory,
          startedAt: Date.now(),
          status: 0,
          timedOut: false,
          stdout: Buffer.from('fresh'),
          stderr: Buffer.alloc(0),
          launchErrorMessage: '',
        },
        key,
      )
      await pruned
      await flushActivityLog()

      expect(await readActivityLog(key)).toContain('$ git status\nfresh\n')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('is no error when the activity folder does not exist', async () => {
    await expect(pruneActivityLogs(now)).resolves.toBeUndefined()
  })
})
