import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Real spawns for every other test in this file; only the two guard tests below override this
// with `mockReturnValueOnce` for one call, so they get a scriptable fake child instead of a real
// process — the two guards they pin are unreachable by any real `rg`/`git ls-files` output.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

import { execFileSync, spawn } from 'node:child_process'
import { findExecutable, NATIVE_WALK_IGNORED_NAMES, nativeWalk, scan, type ScanTools } from '../../../src/main/fileEnumerator.ts'
import { activityKey } from '../../../src/main/activityLog.ts'
import { freshActivityLog, recordedRuns } from '../helpers/activity.ts'
import { GIT } from '../../../src/main/git.ts'

/**
 * Real temporary trees on disk, run through the real tiers — a fake test that never spawns real
 * `git` or exercises the native fallback would prove nothing about the fall-through logic these
 * tests exist for. `rg` itself is stubbed (a tiny script standing in for the binary) so tier 1 is
 * exercised deterministically without depending on whether ripgrep happens to be installed here.
 */

let root: string
let bin: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'steward-enum-'))
  // Kept outside `root` so a stub script never shows up as a file the scan under test could find.
  bin = await mkdtemp(join(tmpdir(), 'steward-enum-bin-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  await rm(bin, { recursive: true, force: true })
})

/** Writes an executable stub outside `root` that prints NUL-separated `paths` and exits `exitCode`. */
async function stub(name: string, paths: readonly string[], exitCode = 0): Promise<string> {
  const path = join(bin, name)
  const body = paths.map((p) => `printf '%s\\0' '${p}'`).join('\n')
  await writeFile(path, `#!/bin/sh\n${body}\nexit ${exitCode}\n`)
  await chmod(path, 0o755)
  return path
}

async function initRepo(dir: string): Promise<void> {
  execFileSync(GIT, ['init', '--quiet'], { cwd: dir })
}

/** Writes an executable stub outside `root` running `body` verbatim as a `/bin/sh` script. */
async function stubScript(name: string, body: string): Promise<string> {
  const path = join(bin, name)
  await writeFile(path, `#!/bin/sh\n${body}\n`)
  await chmod(path, 0o755)
  return path
}

function tools(overrides: Partial<ScanTools> = {}): ScanTools {
  return { ripgrep: null, git: null, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50, ...overrides }
}

describe('findExecutable', () => {
  it('finds a binary via the PATH env override', async () => {
    const path = await stub('mytool', [])
    const found = findExecutable('mytool', { PATH: bin })
    expect(found).toBe(path)
  })

  it('skips a relative PATH entry, which would resolve inside the workspace', async () => {
    await stub('mytool', [])
    const cwd = process.cwd()
    process.chdir(bin)
    try {
      expect(findExecutable('mytool', { PATH: '.' })).toBeNull()
      expect(findExecutable('mytool', { PATH: `.:${bin}` })).toBe(join(bin, 'mytool'))
    } finally {
      process.chdir(cwd)
    }
  })

  it('returns null when the name is on no directory, real or fallback', () => {
    expect(findExecutable('definitely-not-a-real-binary-xyz', { PATH: bin })).toBeNull()
  })
})

describe('scan — tier order and fall-through', () => {
  it('uses ripgrep output when the stub succeeds, without touching git or native', async () => {
    const rg = await stub('rg', ['a.txt', 'nested/b.txt'])
    const matches = await scan(root, { ripgrep: rg, git: null, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    expect(matches).toEqual([
      { path: join(root, 'a.txt'), relativePath: 'a.txt' },
      { path: join(root, 'nested/b.txt'), relativePath: 'nested/b.txt' },
    ])
  })

  it('actually passes `--null` to ripgrep, not just a stub that always emits NUL', async () => {
    // The stub only speaks NUL when it sees `--null` on its own argv — dropping the flag from the
    // real call would make it print a single newline-terminated line instead, which the parser
    // (correctly) never assembles into a path, so the result comes back empty rather than matching.
    const rg = await stubScript(
      'rg',
      `case " $* " in
  *' --null '*) printf 'a.txt\\0nested/b.txt\\0' ;;
  *) printf 'missing-null-flag\\n' ;;
esac`,
    )
    const matches = await scan(root, tools({ ripgrep: rg }))
    expect(matches).toEqual([
      { path: join(root, 'a.txt'), relativePath: 'a.txt' },
      { path: join(root, 'nested/b.txt'), relativePath: 'nested/b.txt' },
    ])
  })

  it('drops a non-UTF-8 entry rather than garbling it into a path', async () => {
    // Bytes 0200/0201 (0x80/0x81) are orphan continuation bytes — not valid UTF-8 on their own —
    // sandwiched between two real, valid paths.
    const rg = await stubScript('rg', `printf '%b' 'a.txt\\000\\200\\201\\000b.txt\\000'`)
    const matches = await scan(root, tools({ ripgrep: rg }))
    expect(matches.map((m) => m.relativePath)).toEqual(['a.txt', 'b.txt'])
  })

  it('ripgrep tier does NOT apply the native fallback ignore set — a `dist/` rg surfaces survives', async () => {
    const rg = await stub('rg', ['dist/bundle.js', 'a.txt'])
    const matches = await scan(root, tools({ ripgrep: rg }))
    expect(matches.map((m) => m.relativePath)).toContain('dist/bundle.js')
  })

  it('falls through to git when the ripgrep stub exits non-zero', async () => {
    const rg = await stub('rg', [], 1)
    await initRepo(root)
    await writeFile(join(root, 'tracked.txt'), 'x')
    const matches = await scan(root, { ripgrep: rg, git: GIT, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    expect(matches.map((m) => m.relativePath).sort()).toEqual(['tracked.txt'])
  })

  it('skips ripgrep entirely when null, going straight to git', async () => {
    await initRepo(root)
    await writeFile(join(root, 'only.txt'), 'x')
    const matches = await scan(root, { ripgrep: null, git: GIT, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    expect(matches.map((m) => m.relativePath)).toEqual(['only.txt'])
  })

  it('git tier respects .gitignore', async () => {
    await initRepo(root)
    await writeFile(join(root, '.gitignore'), 'ignored.txt\n')
    await writeFile(join(root, 'ignored.txt'), 'x')
    await writeFile(join(root, 'tracked.txt'), 'x')
    const matches = await scan(root, { ripgrep: null, git: GIT, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    const paths = matches.map((m) => m.relativePath).sort()
    expect(paths).toContain('tracked.txt')
    expect(paths).not.toContain('ignored.txt')
  })

  // The ⌘K palette's file list must not file a `git ls-files` in the user's activity
  // every time it opens. `gitMatches` never calls `runGit` at all — it has its own streaming
  // subprocess runner (`nulSeparatedOutput`), needed to resolve the moment `limit` paths arrive
  // rather than waiting for the process to `close` — so the tier already can't reach the
  // recording chokepoint. This pins that absence directly, rather than trusting the source read.
  it('the git tier records nothing to the Activity log', async () => {
    freshActivityLog()
    await initRepo(root)
    await writeFile(join(root, 'tracked.txt'), 'x')
    await scan(root, { ripgrep: null, git: GIT, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    expect((await recordedRuns(await activityKey(root)))).toEqual([])
  })

  it('git tier does NOT apply the native fallback ignore set — a tracked node_modules survives', async () => {
    await initRepo(root)
    await mkdir(join(root, 'node_modules'), { recursive: true })
    await writeFile(join(root, 'node_modules', 'pkg.js'), 'x')
    const matches = await scan(root, { ripgrep: null, git: GIT, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    expect(matches.map((m) => m.relativePath)).toContain('node_modules/pkg.js')
  })

  it('falls through to native when the root is not a git repository', async () => {
    await mkdir(join(root, 'node_modules'), { recursive: true })
    await writeFile(join(root, 'node_modules', 'pkg.js'), 'x')
    await writeFile(join(root, 'kept.txt'), 'x')
    const matches = await scan(root, { ripgrep: null, git: GIT, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    const paths = matches.map((m) => m.relativePath)
    expect(paths).toEqual(['kept.txt'])
  })

  it('falls through to native when the git executable itself cannot be launched', async () => {
    await writeFile(join(root, 'kept.txt'), 'x')
    const matches = await scan(root, {
      ripgrep: null,
      git: join(root, 'does-not-exist-git'),
      ignoredNames: NATIVE_WALK_IGNORED_NAMES,
      limit: 50,
    })
    expect(matches.map((m) => m.relativePath)).toEqual(['kept.txt'])
  })

  it('native walk applies the fallback ignore set — node_modules is pruned', async () => {
    await mkdir(join(root, 'node_modules'), { recursive: true })
    await writeFile(join(root, 'node_modules', 'pkg.js'), 'x')
    await writeFile(join(root, 'kept.txt'), 'x')
    const matches = await scan(root, { ripgrep: null, git: null, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    expect(matches.map((m) => m.relativePath)).toEqual(['kept.txt'])
  })

  it('falls through past a ripgrep tier that streams garbage with no NUL separator', async () => {
    const rg = join(bin, 'rg')
    // A megabyte of separator-less output — not speaking the NUL-delimited protocol.
    await writeFile(
      rg,
      `#!/bin/sh\nhead -c 1100000 /dev/zero | tr '\\0' 'x'\n`,
    )
    await chmod(rg, 0o755)
    await writeFile(join(root, 'kept.txt'), 'x')
    const matches = await scan(root, { ripgrep: rg, git: null, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    expect(matches.map((m) => m.relativePath)).toEqual(['kept.txt'])
  })

  it('limit truncates the native walk to exactly `limit` files', async () => {
    for (let i = 0; i < 10; i++) {
      await writeFile(join(root, `f${i}.txt`), 'x')
    }
    const matches = await scan(root, { ripgrep: null, git: null, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 4 })
    expect(matches).toHaveLength(4)
  })

  it('limit truncates a subprocess tier too, without waiting for the whole stream', async () => {
    const rg = await stub(
      'rg',
      Array.from({ length: 20 }, (_, i) => `f${i}.txt`),
    )
    const matches = await scan(root, { ripgrep: rg, git: null, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 5 })
    expect(matches).toHaveLength(5)
  })

  it('limit <= 0 short-circuits to an empty result', async () => {
    await writeFile(join(root, 'a.txt'), 'x')
    const matches = await scan(root, { ripgrep: null, git: null, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 0 })
    expect(matches).toEqual([])
  })

  it('limit <= 0 never even spawns the ripgrep tier', async () => {
    // A stub that would prove it ran by touching a sentinel file — a zero-limit scan must never
    // reach `ripgrepMatches` (let alone spawn a real `rg`) in the first place.
    const sentinel = join(bin, 'called')
    const rg = await stubScript('rg', `touch '${sentinel}'\nprintf 'a.txt\\0'`)
    const matches = await scan(root, tools({ ripgrep: rg, limit: 0 }))
    expect(matches).toEqual([])
    await expect(stat(sentinel)).rejects.toThrow()
  })

  it('maxEntriesScanned counts entries visited, not files collected — a directory-only chain still bounds', async () => {
    // A 10-deep chain of one subdirectory each, with a single file at the very bottom: 10 directory
    // entries visited before the file is ever reached. A cap of 5 must stop the walk with *zero*
    // files collected — `files.length` never grows past 0 until the last step, so a backstop that
    // (wrongly) counted `files.length` instead of entries visited would never trigger and would walk
    // all the way down to the file regardless of the cap.
    let dir = root
    for (let i = 0; i < 10; i++) {
      dir = join(dir, `d${i}`)
      await mkdir(dir)
    }
    await writeFile(join(dir, 'leaf.txt'), 'x')

    const files = await nativeWalk(root, NATIVE_WALK_IGNORED_NAMES, 100, 5)
    expect(files).toHaveLength(0)
  })

  it('an empty tree is a real answer, not a fall-through', async () => {
    const matches = await scan(root, { ripgrep: null, git: null, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    expect(matches).toEqual([])
  })
})

describe('scan — subprocess tiers do not hang', () => {
  it('BUG 1 regression: resolves at `limit` even when the killed tool leaves a descendant holding stdout, instead of waiting on close', async () => {
    // `sh -c` backgrounds a `sleep`, then exits itself immediately — the exact "wrapper whose
    // descendant still holds the pipe" shape the review's stub proved hangs a `close`-based reader:
    // SIGTERM to the *stub* does nothing to the detached `sleep`, so the pipe's write end stays open
    // and `close` never fires. Resolving at `limit` instead must return promptly regardless.
    const rg = await stubScript('rg', `printf 'a.txt\\0b.txt\\0c.txt\\0'\nsh -c 'sleep 30' &\nexit 0`)
    const start = Date.now()
    const matches = await scan(root, tools({ ripgrep: rg, limit: 3 }))
    expect(Date.now() - start).toBeLessThan(2_000)
    expect(matches.map((m) => m.relativePath)).toEqual(['a.txt', 'b.txt', 'c.txt'])
  })

  it('ignores a truncated tool\'s eventual non-zero exit — the answer was already handed back', async () => {
    // Emits `limit` paths immediately, then sleeps well past when `scan` must already have resolved
    // before exiting non-zero. If truncation ever went back to waiting on the process (as it did
    // before this fix), the non-zero exit would discard the result and this would come back empty.
    const rg = await stubScript('rg', `printf 'a.txt\\0b.txt\\0c.txt\\0'\nsleep 1\nexit 7`)
    const start = Date.now()
    const matches = await scan(root, tools({ ripgrep: rg, limit: 3 }))
    expect(Date.now() - start).toBeLessThan(800)
    expect(matches.map((m) => m.relativePath)).toEqual(['a.txt', 'b.txt', 'c.txt'])
  })

  it('a tool that hangs without reaching `limit` is bounded by timeoutMs, and the tier falls through', async () => {
    const rg = await stubScript('rg', `printf 'only-one.txt\\0'\nsleep 30`)
    await writeFile(join(root, 'native-fallback.txt'), 'x')
    const start = Date.now()
    const matches = await scan(root, tools({ ripgrep: rg, timeoutMs: 150 }))
    expect(Date.now() - start).toBeLessThan(2_000)
    expect(matches.map((m) => m.relativePath)).toEqual(['native-fallback.txt'])
  })
})

describe('nulSeparatedOutput — guards unreachable by real tools', () => {
  it('drops zero-length entries produced by consecutive NUL separators', async () => {
    const rg = await stub('rg', ['', 'a.txt', '', 'b.txt'])
    const matches = await scan(root, tools({ ripgrep: rg }))
    expect(matches.map((m) => m.relativePath)).toEqual(['a.txt', 'b.txt'])
  })

  /** A scriptable stand-in for a `ChildProcess`, so a straggler event or a hang can be driven by hand. */
  function fakeChild(): { stdout: EventEmitter; exitCode: number | null; kill: ReturnType<typeof vi.fn> } & EventEmitter {
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; exitCode: number | null; kill: ReturnType<typeof vi.fn> }
    child.stdout = new EventEmitter()
    child.exitCode = null
    child.kill = vi.fn()
    return child
  }

  it('ignores a straggler `data` event that lands after truncation already resolved, instead of re-killing', async () => {
    const child = fakeChild()
    vi.mocked(spawn).mockReturnValueOnce(child as never)
    const p = scan(root, tools({ ripgrep: '/bin/true', limit: 3 }))
    child.stdout.emit('data', Buffer.from('a.txt\0b.txt\0c.txt\0'))
    const matches = await p
    expect(matches.map((m) => m.relativePath)).toEqual(['a.txt', 'b.txt', 'c.txt'])
    expect(child.kill).toHaveBeenCalledTimes(1)
    child.stdout.emit('data', Buffer.from('d.txt\0'))
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('kills the hung tool when timeoutMs fires, not just resolves null and abandons it', async () => {
    const child = fakeChild()
    vi.mocked(spawn).mockReturnValueOnce(child as never)
    vi.useFakeTimers()
    try {
      const p = scan(root, tools({ ripgrep: '/bin/true', limit: 3, timeoutMs: 100 }))
      await vi.advanceTimersByTimeAsync(100)
      await p
    } finally {
      vi.useRealTimers()
    }
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })
})
