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
/** Answers by arguments instead of from `nextResults`, for reads that run more than one git command. */
let answer: ((args: readonly string[], cwd: string) => GitResult) | null = null

function gitResult(overrides: Partial<GitResult>): GitResult {
  return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, ...overrides }
}

// Spread rather than hand-listed, so a later import from `git.ts` doesn't break this file.
vi.mock('../../../src/main/git.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/main/git.ts')>()),
  runGit: (args: readonly string[], cwd: string): Promise<GitResult> => {
    runs.push(cwd)
    if (answer !== null) return Promise.resolve(answer(args, cwd))
    return Promise.resolve(nextResults.shift() ?? gitResult({ status: 128 }))
  },
}))

const { readRepoWorkspaces, readWorkspaceLogos } = await import('../../../src/main/githubRemote.ts')

const ORIGIN = gitResult({ stdout: Buffer.from('git@github.com:automattic/steward.git\n') })
/** A spawn that never reported an exit code: `runGit` reports both this and a timeout kill as `null`. */
const NO_EXIT = gitResult({ status: null })

let root: string
let path: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'steward-logo-cache-'))
  const configDir = join(root, 'config')
  await mkdir(configDir, { recursive: true })
  process.env.STEWARD_CONFIG_DIR = configDir
  // A fresh path per test, since the cache under test is module-level and never invalidated.
  path = await mkdtemp(join(root, 'ws-'))
  await mkdir(join(path, '.git'))
  await writeFile(join(configDir, 'workspaces.json'), JSON.stringify({ workspaces: [{ id: 'a', name: 'steward', path }] }))
  runs.length = 0
  nextResults = []
  answer = null
})

afterEach(async () => {
  delete process.env.STEWARD_CONFIG_DIR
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

describe('the Pull Requests screen\'s repository map', () => {
  async function workspaces(remotes: Record<string, { names: string; origin: string; filter?: string }>): Promise<Record<string, string>> {
    const paths: Record<string, string> = {}
    for (const id of Object.keys(remotes)) paths[id] = await mkdtemp(join(root, `${id}-`))
    await writeFile(
      join(process.env.STEWARD_CONFIG_DIR!, 'workspaces.json'),
      JSON.stringify({ workspaces: Object.keys(remotes).map((id) => ({ id, name: id, path: paths[id] })) }),
    )
    answer = (args, cwd) => {
      const id = Object.keys(paths).find((key) => paths[key] === cwd)!
      const remote = remotes[id]!
      if (args[1] !== '-v') return gitResult({ stdout: Buffer.from(remote.origin) })
      const url = remote.origin.trim()
      const lines = remote.names.split('\n').filter((name) => name !== '').map((name) => `${name}\t${url} (fetch)${remote.filter ?? ''}\n${name}\t${url} (push)\n`)
      return gitResult({ stdout: Buffer.from(lines.join('')) })
    }
    return paths
  }

  it('maps a lower-cased owner/repo to the first workspace whose only remote is origin on github.com', async () => {
    await workspaces({
      first: { names: 'origin\n', origin: 'git@github.com:WordPress/Gutenberg.git\n' },
      second: { names: 'origin\n', origin: 'https://github.com/wordpress/gutenberg\n' },
      fork: { names: 'origin\nupstream\n', origin: 'git@github.com:me/app.git\n' },
      gitlab: { names: 'origin\n', origin: 'git@gitlab.com:me/tool.git\n' },
    })
    expect(await readRepoWorkspaces()).toEqual({ 'wordpress/gutenberg': 'first' })
  })

  it('sees a remote added after the first read', async () => {
    const remote = { names: 'origin\n', origin: 'git@github.com:me/app.git\n' }
    await workspaces({ app: remote })
    expect(await readRepoWorkspaces()).toEqual({ 'me/app': 'app' })

    remote.names = 'origin\nupstream\n'
    expect(await readRepoWorkspaces()).toEqual({})
  })

  it('reads the origin of a partial clone, whose fetch line ends in its filter', async () => {
    await workspaces({ app: { names: 'origin\n', origin: 'https://github.com/me/app.git\n', filter: ' [blob:none]' } })
    expect(await readRepoWorkspaces()).toEqual({ 'me/app': 'app' })
  })

  it('sees origin pointed at another repository after the first read', async () => {
    const remote = { names: 'origin\n', origin: 'git@github.com:me/app.git\n' }
    await workspaces({ app: remote })
    expect(await readRepoWorkspaces()).toEqual({ 'me/app': 'app' })

    remote.origin = 'git@github.com:me/renamed.git\n'
    expect(await readRepoWorkspaces()).toEqual({ 'me/renamed': 'app' })
  })

  // `gh pr checkout <number>` would pick `upstream`, a different repository, so the clone is left out.
  it('leaves out a clone with a second remote', async () => {
    await workspaces({ fork: { names: 'origin\nupstream\n', origin: 'git@github.com:me/app.git\n' } })
    expect(await readRepoWorkspaces()).toEqual({})
  })
})
