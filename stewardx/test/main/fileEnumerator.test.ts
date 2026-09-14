import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findExecutable, NATIVE_WALK_IGNORED_NAMES, nativeWalk, scan } from '../../src/main/fileEnumerator.ts'
import { GIT } from '../../src/main/git.ts'

/**
 * Real temporary trees on disk, run through the real tiers — a fake test that never spawns real
 * `git` or exercises the native fallback would prove nothing about the fall-through logic these
 * tests exist for. `rg` itself is stubbed (a tiny script standing in for the binary) so tier 1 is
 * exercised deterministically without depending on whether ripgrep happens to be installed here.
 */

let root: string
let bin: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stewardx-enum-'))
  // Kept outside `root` so a stub script never shows up as a file the scan under test could find.
  bin = await mkdtemp(join(tmpdir(), 'stewardx-enum-bin-'))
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

describe('findExecutable', () => {
  it('finds a binary via the PATH env override', async () => {
    const path = await stub('mytool', [])
    const found = findExecutable('mytool', { PATH: bin })
    expect(found).toBe(path)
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

  it('maxEntriesScanned backstops the native walk independent of `limit`', async () => {
    // 3 subdirectories x 3 files = 12 entries visited (3 dirs + 9 files); a cap of 5 must stop the
    // walk well short of collecting all 9 files, even though `limit` (100) never binds.
    for (let d = 0; d < 3; d++) {
      const sub = join(root, `dir${d}`)
      await mkdir(sub)
      for (let f = 0; f < 3; f++) {
        await writeFile(join(sub, `f${f}.txt`), 'x')
      }
    }
    const files = await nativeWalk(root, NATIVE_WALK_IGNORED_NAMES, 100, 5)
    expect(files.length).toBeLessThan(9)
  })

  it('an empty tree is a real answer, not a fall-through', async () => {
    const matches = await scan(root, { ripgrep: null, git: null, ignoredNames: NATIVE_WALK_IGNORED_NAMES, limit: 50 })
    expect(matches).toEqual([])
  })
})
