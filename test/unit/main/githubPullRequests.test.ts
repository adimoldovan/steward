import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, describe, expect, it } from 'vitest'
import { readGitHubPullRequests, searchGitHubPullRequests } from '../../../src/main/githubPullRequests.ts'
import type { Spawn } from '../../../src/main/externalApps.ts'

const CWD = realpathSync(tmpdir())

interface FakeChild extends EventEmitter {
  stdout: EventEmitter
  stderr: EventEmitter
  kill: () => void
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => undefined })
  return child
}

function fakeSpawn(): { spawn: Spawn; calls: Array<{ file: string; args: string[]; options: unknown }>; children: FakeChild[] } {
  const children: FakeChild[] = []
  const calls: Array<{ file: string; args: string[]; options: unknown }> = []
  const spawn = ((file: string, args: readonly string[], options: unknown) => {
    calls.push({ file, args: [...args], options })
    const child = fakeChild()
    children.push(child)
    return child as unknown as ReturnType<Spawn>
  }) as Spawn
  return { spawn, calls, children }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

const OLD = { number: 1, title: 'old', url: 'https://x/1', author: null, isDraft: false, updatedAt: '2026-01-01T00:00:00Z' }
const NEW = { number: 2, title: 'new', url: 'https://x/2', author: null, isDraft: false, updatedAt: '2026-06-01T00:00:00Z' }

/**
 * The thin reader half of `GitHubPullRequestsReader`. Per-query command/parse/merge logic is pinned
 * in `test/shared/githubPullRequest.test.ts`; this checks the reader's own job — firing both queries
 * concurrently, picking the primary command by filter, and P7-R33's silent swallow of a
 * review-requested failure.
 */
describe('readGitHubPullRequests', () => {
  it("runs both of a remote workspace's queries through its prefix, rooted at the VM path", async () => {
    const { spawn, calls } = fakeSpawn()
    void readGitHubPullRequests('/Users/me/OrbStack/dev-vm/srv/app', 'all', 'gh', { spawn }, 'orb -m dev-vm')
    await settle()
    expect(calls.map((call) => call.args[3])).toEqual([
      "orb -m dev-vm sh -c 'cd '\\''/srv/app'\\'' && exec gh pr list --state open --json number,title,url,author,isDraft,updatedAt --limit 100'",
      "orb -m dev-vm sh -c 'cd '\\''/srv/app'\\'' && exec gh pr list --state open --search '\\''review-requested:@me'\\'' --json number,title,url,author,isDraft,updatedAt --limit 100'",
    ])
  })

  it('fires the primary (mine) and review-requested queries concurrently, in cwd, and merges them', async () => {
    const { spawn, calls, children } = fakeSpawn()
    const result = readGitHubPullRequests(CWD, 'mine', 'gh', { spawn })
    await settle()

    expect(calls).toHaveLength(2)
    expect(calls[0]!.args[3]).toContain("--search 'involves:@me'")
    expect(calls[1]!.args[3]).toContain("--search 'review-requested:@me'")
    expect((calls[0]!.options as { cwd: string }).cwd).toBe(CWD)
    expect((calls[1]!.options as { cwd: string }).cwd).toBe(CWD)

    children[0]!.stdout.emit('data', Buffer.from(JSON.stringify([OLD])))
    children[0]!.emit('close', 0)
    children[1]!.stdout.emit('data', Buffer.from(JSON.stringify([NEW])))
    children[1]!.emit('close', 0)

    expect(await result).toEqual({
      status: 'ok',
      value: [
        { ...NEW, reviewRequested: true },
        { ...OLD, reviewRequested: false },
      ],
    })
  })

  it("picks allCommand for the 'all' filter", async () => {
    const { spawn, calls, children } = fakeSpawn()
    const result = readGitHubPullRequests(CWD, 'all', 'gh', { spawn })
    await settle()
    expect(calls[0]!.args[3]).not.toContain('--search')
    children[0]!.emit('close', 0)
    children[1]!.emit('close', 0)
    await result
  })

  // P7-R33: a failed review-requested query is swallowed to [] — the primary's PRs still come back,
  // correct and untagged, with no error surfaced for the second query's own failure.
  it('P7-R33: swallows a review-requested-query failure, still returning the primary PRs untagged', async () => {
    const { spawn, children } = fakeSpawn()
    const result = readGitHubPullRequests(CWD, 'all', 'gh', { spawn })
    await settle()

    children[0]!.stdout.emit('data', Buffer.from(JSON.stringify([OLD])))
    children[0]!.emit('close', 0)
    children[1]!.emit('error', new Error('spawn ENOENT'))

    expect(await result).toEqual({ status: 'ok', value: [{ ...OLD, reviewRequested: false }] })
  })

  // P7-R11 / P7-R9: only the primary query's failure reaches the caller as `unavailable` — never
  // renderable as "no open pull requests".
  it('reports unavailable when the primary query itself fails, regardless of the review-requested query', async () => {
    const { spawn, children } = fakeSpawn()
    const result = readGitHubPullRequests(CWD, 'all', 'gh', { spawn })
    await settle()

    children[0]!.emit('error', new Error('spawn ENOENT'))
    children[1]!.stdout.emit('data', Buffer.from(JSON.stringify([NEW])))
    children[1]!.emit('close', 0)

    expect(await result).toEqual({ status: 'unavailable', message: "Couldn't run gh. Is the GitHub CLI installed?" })
  })
})

describe('searchGitHubPullRequests', () => {
  // Every command in it is harmless on purpose: a quoting regression runs it in a real shell.
  const HOSTILE = "it's $(touch pwned); touch pwned-too\n`id` \"x\""

  // A stand-in `gh` that prints each argument it receives NUL-terminated, so a real `/bin/sh` shows
  // how the command line splits. No real `gh` runs.
  const bin = mkdtempSync(join(realpathSync(tmpdir()), 'stewardx-search-argv-'))
  const fakeGh = join(bin, 'gh')
  writeFileSync(fakeGh, '#!/bin/sh\nfor a in "$@"; do printf \'%s\\0\' "$a"; done\n')
  chmodSync(fakeGh, 0o755)
  afterAll(() => rmSync(bin, { recursive: true, force: true }))

  function argvOf(line: string, prelude = ''): string[] {
    const out = execFileSync('/bin/sh', ['-c', `${prelude}${line}`], { cwd: bin, env: { PATH: '/usr/bin:/bin', HOME: bin } })
    return out.toString('utf8').split('\0').slice(0, -1)
  }

  async function commandLine(cwd: string, remote: string | null): Promise<string> {
    const { spawn, calls, children } = fakeSpawn()
    const done = searchGitHubPullRequests(cwd, HOSTILE, fakeGh, { spawn }, remote)
    await settle()
    expect(calls).toHaveLength(1)
    children[0]!.emit('close', 0)
    await done
    return calls[0]!.args[3]!
  }

  it('P7-R21: hands gh a hostile query as exactly one --search argument', async () => {
    const argv = argvOf(await commandLine(CWD, null))
    expect(argv).toEqual(['pr', 'list', '--state', 'open', '--search', HOSTILE, '--json', 'number,title,url,author,isDraft,updatedAt', '--limit', '100'])
  })

  it("runs a remote workspace's search through its prefix, rooted at the VM path, with the query still one argument", async () => {
    const line = await commandLine(`/Users/me/OrbStack/dev-vm${bin}`, 'orb -m dev-vm')
    expect(line.startsWith(`orb -m dev-vm sh -c 'cd `)).toBe(true)
    // `orb -m dev-vm <cmd…>` becomes `<cmd…>` here, so the prefixed line runs for real on this machine.
    expect(argvOf(line, 'orb() { shift 2; "$@"; }; ')).toContain(HOSTILE)
    expect(argvOf(line, 'orb() { shift 2; "$@"; }; ').filter((arg) => arg === HOSTILE)).toHaveLength(1)
  })

  it('returns the rows sorted, with no review badge', async () => {
    const { spawn, children } = fakeSpawn()
    const result = searchGitHubPullRequests(CWD, 'x', 'gh', { spawn })
    await settle()
    children[0]!.stdout.emit('data', Buffer.from(JSON.stringify([OLD, NEW])))
    children[0]!.emit('close', 0)
    expect(await result).toEqual({ status: 'ok', value: [{ ...NEW, reviewRequested: false }, { ...OLD, reviewRequested: false }] })
  })

  it('reports a failed search as unavailable', async () => {
    const { spawn, children } = fakeSpawn()
    const result = searchGitHubPullRequests(CWD, 'x', 'gh', { spawn })
    await settle()
    children[0]!.emit('error', new Error('spawn ENOENT'))
    expect(await result).toEqual({ status: 'unavailable', message: "Couldn't run gh. Is the GitHub CLI installed?" })
  })
})
