import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile, unlink, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_LOG } from '../../../src/shared/gitLog.ts'

const runs: Array<{ args: readonly string[]; status: number | null }> = []

vi.mock('../../../src/main/git.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/git.ts')>()
  return {
    ...actual,
    runGit: async (...args: Parameters<typeof actual.runGit>) => {
      const result = await actual.runGit(...args)
      runs.push({ args: args[0], status: result.status })
      return result
    },
  }
})

const { readGitLog, readCommitFiles } = await import('../../../src/main/gitLog.ts')

let root: string
let repo: string
let origin: string

function git(args: string[], cwd = repo): string {
  return execFileSync(
    '/usr/bin/git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8' },
  ).trim()
}

async function commit(message: string, file = 'f.txt', cwd = repo): Promise<string> {
  await writeFile(join(cwd, file), `${message}\n`)
  git(['add', '-A'], cwd)
  git(['commit', '-qm', message], cwd)
  return git(['rev-parse', 'HEAD'], cwd)
}

function withOrigin(): void {
  git(['init', '-q', '--bare', '-b', 'main', origin], root)
  git(['remote', 'add', 'origin', origin])
  git(['push', '-q', '-u', 'origin', 'main'])
}

beforeEach(async () => {
  runs.length = 0
  root = await mkdtemp(join(tmpdir(), 'stewardx-gitlog-'))
  repo = join(root, 'repo')
  origin = join(root, 'origin.git')
  git(['init', '-q', '-b', 'main', repo], root)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('readGitLog', () => {
  it('feature branch that merged main: branch-only marks, base pill on main\'s tip, tags read', async () => {
    await commit('root')
    withOrigin()
    git(['remote', 'set-head', 'origin', 'main'])
    git(['switch', '-q', '-c', 'feat'])
    await commit('mine', 'm.txt')
    git(['switch', '-q', 'main'])
    const mainTip = await commit('trunk work', 't.txt')
    git(['tag', 'v1'])
    git(['push', '-q', 'origin', 'main'])
    git(['switch', '-q', 'feat'])
    git(['merge', '-q', '--no-edit', 'main'])
    const log = await readGitLog(repo, repo, 50)
    const bySubject = Object.fromEntries(log.commits.map((c) => [c.subject.split(' ')[0], c]))
    expect(bySubject['mine']?.branchOnly).toBe(true)
    expect(bySubject['Merge']?.branchOnly).toBe(true)
    expect(bySubject['trunk']?.branchOnly).toBe(false)
    expect(bySubject['root']?.branchOnly).toBe(false)
    expect(bySubject['trunk']?.tags).toEqual(['v1'])
    expect(log.base).toEqual({ name: 'origin/main', hash: mainTip })
    expect(runs.filter((r) => r.status !== 0)).toEqual([])
  })

  it('a feature branch tracking origin/main still gets the base', async () => {
    const one = await commit('one')
    withOrigin()
    git(['switch', '-q', '-c', 'feat', 'origin/main'])
    await commit('mine', 'm.txt')
    const log = await readGitLog(repo, repo, 50)
    expect(log.base).toEqual({ name: 'origin/main', hash: one })
    expect(log.commits.map((c) => c.branchOnly)).toEqual([true, false])
  })

  it('log.decorate=full in config still gives short tag names', async () => {
    await commit('one')
    git(['tag', 'v1'])
    git(['config', 'log.decorate', 'full'])
    const log = await readGitLog(repo, repo, 50)
    expect(log.commits[0]?.tags).toEqual(['v1'])
  })

  it('on the base branch itself: no base, nothing branch-only', async () => {
    await commit('one')
    withOrigin()
    git(['remote', 'set-head', 'origin', 'main'])
    await commit('two')
    const log = await readGitLog(repo, repo, 50)
    expect(log.base).toBeNull()
    expect(log.commits.every((c) => !c.branchOnly)).toBe(true)
  })

  it('no remote: a local main is the base of another branch', async () => {
    const root = await commit('one')
    git(['switch', '-q', '-c', 'feat'])
    await commit('two')
    const log = await readGitLog(repo, repo, 50)
    expect(log.base).toEqual({ name: 'main', hash: root })
    expect(log.commits.map((c) => c.branchOnly)).toEqual([true, false])
  })

  it('a message containing separator bytes stays one commit', async () => {
    const message = 'Sneaky\x1e' + 'd'.repeat(40) + '\x1fEve\x1f2026-01-01T00:00:00Z\x1ffake'
    await writeFile(join(repo, 'f.txt'), 'x\n')
    await writeFile(join(root, 'msg'), message)
    git(['add', '-A'])
    git(['commit', '-q', '-F', join(root, 'msg')])
    const log = await readGitLog(repo, repo, 50)
    expect(log.commits).toHaveLength(1)
    expect(log.commits[0]?.message).toBe(message)
  })

  it('unborn branch: an empty log', async () => {
    expect(await readGitLog(repo, repo, 50)).toEqual(EMPTY_LOG)
    expect(runs.every((r) => r.status === 0)).toBe(true)
  })

  it('no upstream, no remote: every commit unpushed', async () => {
    await commit('one')
    await commit('two')
    await commit('three')
    const log = await readGitLog(repo, repo, 50)
    expect(log.commits.map((c) => c.subject)).toEqual(['three', 'two', 'one'])
    expect(log.commits.every((c) => !c.pushed)).toBe(true)
    expect(log.upstream).toBeNull()
    expect(runs.filter((r) => r.status !== 0)).toEqual([])
  })

  it('upstream at tip: tag on the upstream commit, newer one unpushed', async () => {
    await commit('one')
    const second = await commit('two')
    withOrigin()
    await commit('three')
    const log = await readGitLog(repo, repo, 50)
    expect(log.commits.map((c) => c.pushed)).toEqual([false, true, true])
    expect(log.upstream).toEqual({ name: 'origin/main', hash: second })
  })

  it('behind: all pushed, upstream tip is not in the log', async () => {
    await commit('one')
    await commit('two')
    withOrigin()
    git(['reset', '-q', '--hard', 'HEAD~1'])
    const log = await readGitLog(repo, repo, 50)
    expect(log.commits.map((c) => c.pushed)).toEqual([true])
    expect(log.upstream).toBeNull()
  })

  it('diverged: the local commit is unpushed, no upstream tag', async () => {
    await commit('one')
    withOrigin()
    await commit('local')
    const other = join(root, 'other')
    git(['clone', '-q', origin, other], root)
    await commit('remote', 'g.txt', other)
    git(['push', '-q', 'origin', 'main'], other)
    git(['fetch', '-q'])
    const log = await readGitLog(repo, repo, 50)
    expect(log.commits.map((c) => [c.subject, c.pushed])).toEqual([
      ['local', false],
      ['one', true],
    ])
    expect(log.upstream).toBeNull()
  })

  it('gone upstream: falls back to --remotes, no failed git run', async () => {
    await commit('one')
    withOrigin()
    await commit('two')
    git(['update-ref', '-d', 'refs/remotes/origin/main'])
    const log = await readGitLog(repo, repo, 50)
    expect(log.commits.map((c) => c.pushed)).toEqual([false, false])
    expect(log.upstream).toBeNull()
    expect(runs.length).toBeGreaterThan(0)
    expect(runs.filter((r) => r.status !== 0)).toEqual([])
  })

  it('unborn branch whose name prefixes another branch: empty log, no failed run', async () => {
    await commit('one')
    git(['branch', 'feat/x'])
    git(['checkout', '-q', '--orphan', 'feat'])
    expect(await readGitLog(repo, repo, 50)).toEqual(EMPTY_LOG)
    expect(runs.filter((r) => r.status !== 0)).toEqual([])
  })

  it('detached: all pushed, no upstream', async () => {
    await commit('one')
    await commit('two')
    git(['checkout', '-q', '--detach'])
    const log = await readGitLog(repo, repo, 50)
    expect(log.commits.map((c) => c.pushed)).toEqual([true, true])
    expect(log.upstream).toBeNull()
    expect(runs.filter((r) => r.status !== 0)).toEqual([])
  })

  it('paging: limit + 1 decides hasMore', async () => {
    for (let i = 0; i < 52; i++) await commit(`c${i}`)
    const first = await readGitLog(repo, repo, 50)
    expect(first.commits).toHaveLength(50)
    expect(first.hasMore).toBe(true)
    const all = await readGitLog(repo, repo, 100)
    expect(all.commits).toHaveLength(52)
    expect(all.hasMore).toBe(false)
  })
})

describe('readCommitFiles', () => {
  it('lists modified, added, deleted and renamed files; the root commit as added', async () => {
    await writeFile(join(repo, 'a.txt'), 'a\n')
    await writeFile(join(repo, 'c.txt'), 'c\n')
    await writeFile(join(repo, 'd.txt'), 'some longer content so the rename is detected\n')
    git(['add', '-A'])
    git(['commit', '-qm', 'root'])
    const root1 = git(['rev-parse', 'HEAD'])
    await writeFile(join(repo, 'a.txt'), 'a2\n')
    await writeFile(join(repo, 'b.txt'), 'b\n')
    await unlink(join(repo, 'c.txt'))
    await rename(join(repo, 'd.txt'), join(repo, 'e.txt'))
    git(['add', '-A'])
    git(['commit', '-qm', 'changes'])
    const head = git(['rev-parse', 'HEAD'])

    const files = await readCommitFiles(repo, repo, head)
    expect(files?.map((f) => [f.kind, f.path, f.originalPath])).toEqual([
      ['modified', 'a.txt', null],
      ['added', 'b.txt', null],
      ['deleted', 'c.txt', null],
      ['renamed', 'e.txt', 'd.txt'],
    ])
    const rootFiles = await readCommitFiles(repo, repo, root1)
    expect(rootFiles?.map((f) => f.kind)).toEqual(['added', 'added', 'added'])
  })

  it('root commit still lists files with log.showRoot=false', async () => {
    git(['config', 'log.showRoot', 'false'])
    const first = await commit('root')
    const files = await readCommitFiles(repo, repo, first)
    expect(files?.map((f) => [f.kind, f.path])).toEqual([['added', 'f.txt']])
  })

  it('a merge lists the side branch file (first-parent diff)', async () => {
    await commit('base')
    git(['checkout', '-q', '-b', 'side'])
    await commit('side', 'side.txt')
    git(['checkout', '-q', 'main'])
    await commit('main work', 'main.txt')
    git(['merge', '-q', '--no-ff', '-m', 'merge', 'side'])
    const files = await readCommitFiles(repo, repo, git(['rev-parse', 'HEAD']))
    expect(files?.map((f) => f.path)).toEqual(['side.txt'])
  })

  it('refuses a non-hash without running git', async () => {
    expect(await readCommitFiles(repo, repo, '--output=/tmp/x')).toBeNull()
    expect(runs).toEqual([])
  })

  it('null when git fails', async () => {
    expect(await readCommitFiles(repo, repo, 'a'.repeat(40))).toBeNull()
  })
})
