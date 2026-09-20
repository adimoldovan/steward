import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitResult } from '../../../src/main/git.ts'

/**
 * `readWorkspaceLogos` memoises `git remote get-url origin` by path, and deliberately does *not*
 * cache a run that never reported an exit code — a launch failure or a kill on timeout, which is
 * what a path on an unmounted volume or a VM that isn't up looks like. Cached, that path would be
 * written off for the life of the process, and the next read would never try again.
 *
 * Only the *number* of runs can show that, so `runGit` is mocked here rather than in
 * `githubRemote.test.ts`, whose `repoURL` cases want the real one. `.git` is a bare directory: the
 * repository predicate the read gates on only stats it, and no real git runs in this file.
 */
const runs: string[] = []
let nextResults: GitResult[] = []

function gitResult(overrides: Partial<GitResult>): GitResult {
  return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, ...overrides }
}

// Spread rather than hand-listed, so a later import from `git.ts` doesn't break this file.
vi.mock('../../../src/main/git.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/main/git.ts')>()),
  runGit: (_args: readonly string[], cwd: string): Promise<GitResult> => {
    runs.push(cwd)
    return Promise.resolve(nextResults.shift() ?? gitResult({ status: 128 }))
  },
}))

const { readWorkspaceLogos } = await import('../../../src/main/githubRemote.ts')

const ORIGIN = gitResult({ stdout: Buffer.from('git@github.com:automattic/steward.git\n') })
/** A spawn that never reported an exit code: `runGit` reports both this and a timeout kill as `null`. */
const NO_EXIT = gitResult({ status: null })

let root: string
let path: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stewardx-logo-cache-'))
  const configDir = join(root, 'config')
  await mkdir(configDir, { recursive: true })
  process.env.STEWARDX_CONFIG_DIR = configDir
  // A fresh path per test, since the cache under test is module-level and never invalidated.
  path = await mkdtemp(join(root, 'ws-'))
  await mkdir(join(path, '.git'))
  await writeFile(join(configDir, 'workspaces.json'), JSON.stringify({ workspaces: [{ id: 'a', name: 'steward', path }] }))
  runs.length = 0
  nextResults = []
})

afterEach(async () => {
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(root, { recursive: true, force: true })
})

describe('the avatar URL memo', () => {
  // MUTATION: caching the `status === null` case writes the path off for the life of the process —
  // the second read then returns `{}` and never spawns git again.
  it('tries again after a run that never reported an exit code', async () => {
    nextResults = [NO_EXIT]
    expect(await readWorkspaceLogos()).toEqual({})

    nextResults = [ORIGIN]
    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.com/automattic.png' })
    expect(runs).toEqual([path, path])
  })

  // The positive control for the test above: an answer that *did* land is cached, so the second read
  // spawns nothing. Without this, the test above would also pass with no cache at all.
  it('spawns nothing for a path it has already answered for', async () => {
    nextResults = [ORIGIN]
    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.com/automattic.png' })

    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.com/automattic.png' })
    expect(runs).toEqual([path])
  })

  // The rule is "any exit code at all is an answer, `null` is not" — 128 is what `git remote get-url`
  // reports for a repository with no origin, and asking again on every config write buys nothing.
  it('caches a run that reported an exit code but named no remote', async () => {
    nextResults = [gitResult({ status: 128 })]
    expect(await readWorkspaceLogos()).toEqual({})

    nextResults = [ORIGIN]
    expect(await readWorkspaceLogos()).toEqual({})
    expect(runs).toEqual([path])
  })
})
