import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GitResult } from '../../../src/main/git.ts'
import { parseRemote, readWorkspaceLogos, repoURL, resolveOrigin } from '../../../src/main/githubRemote.ts'

function gitResult(overrides: Partial<GitResult> = {}): GitResult {
  return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, ...overrides }
}

describe('parseRemote', () => {
  it('parses SCP-like SSH, stripping the user and the .git suffix', () => {
    expect(parseRemote('git@github.com:acme/steward.git')).toBe('https://github.com/acme/steward')
  })

  // A truncated owner/repo names a different repository, so the browse link refuses it.
  it('refuses a path with more than two components rather than truncating it', () => {
    expect(parseRemote('https://github.com/acme/steward/extra/nesting')).toBeNull()
    expect(parseRemote('git@gitlab.com:group/subgroup/repo.git')).toBeNull()
  })

  // Refused, not cleaned — a sanitised name would still be a guess at the repository.
  it('refuses a host, owner or repo holding whitespace or a control character', () => {
    expect(parseRemote('git@github.com:acme/ste ward.git')).toBeNull()
    expect(parseRemote('git@github.com:a\tc/steward.git')).toBeNull()
    expect(parseRemote('https://git\u0001hub.com/acme/steward')).toBeNull()
  })
})

describe('resolveOrigin', () => {
  // MUTATION: dropping the status check (parsing stdout regardless of exit code) reddens this —
  // the stdout here is a perfectly parseable remote, so only the status check can reject it.
  it('is null on a non-zero exit, even when stdout happens to hold a parseable remote', () => {
    expect(
      resolveOrigin(gitResult({ status: 128, stdout: Buffer.from('git@github.com:acme/steward.git\n') })),
    ).toBeNull()
  })
})

let repo: string

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'steward-githubremote-repo-'))
  execFileSync('/usr/bin/git', ['init', '--quiet'], { cwd: repo })
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
})

describe('repoURL', () => {
  it('resolves the parsed origin remote of a real repository', async () => {
    execFileSync('/usr/bin/git', ['remote', 'add', 'origin', 'git@github.com:acme/steward.git'], { cwd: repo })
    expect(await repoURL(repo)).toBe('https://github.com/acme/steward')
  })

  it('is null when the repository has no origin remote', async () => {
    expect(await repoURL(repo)).toBeNull()
  })
})

/**
 * `readWorkspaceLogos` is the half that turns a cloned repository's own `.git/config` into a URL the
 * renderer then fetches, so it is the half that most needs a spec. Real repositories in temp
 * directories, and a real `workspaces.json` — the filters (worktree, archived, non-repo) and the
 * owner encoding are all things a mock of `runGit` would only assert back at itself.
 */
describe('readWorkspaceLogos', () => {
  let configDir: string
  let root: string

  async function newRepo(remote: string | null): Promise<string> {
    const path = await mkdtemp(join(root, 'ws-'))
    execFileSync('/usr/bin/git', ['init', '--quiet'], { cwd: path })
    if (remote !== null) execFileSync('/usr/bin/git', ['remote', 'add', 'origin', remote], { cwd: path })
    return path
  }

  async function writeConfig(workspaces: Array<Record<string, unknown>>): Promise<void> {
    await writeFile(join(configDir, 'workspaces.json'), JSON.stringify({ workspaces }))
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'steward-logos-'))
    configDir = join(root, 'config')
    await mkdir(configDir, { recursive: true })
    process.env.STEWARD_CONFIG_DIR = configDir
  })

  afterEach(async () => {
    delete process.env.STEWARD_CONFIG_DIR
    await rm(root, { recursive: true, force: true })
  })

  it("builds the owner avatar URL from the remote's own host", async () => {
    const path = await newRepo('git@github.com:acme/steward.git')
    await writeConfig([{ id: 'a', name: 'steward', path }])
    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.com/acme.png' })
  })

  // The host is the remote's, not github.com's, so a GitHub Enterprise workspace gets its own
  // server's picture rather than a stranger's account on github.com under the same owner name.
  it('keeps a GitHub Enterprise host', async () => {
    const path = await newRepo('git@github.example.com:team/project.git')
    await writeConfig([{ id: 'a', name: 'project', path }])
    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.example.com/team.png' })
  })

  // MUTATION: dropping the `encodeURIComponent` leaves the `?` literal, and the renderer's
  // `?size=…` then lands in the query of a URL whose path is only `/ow`.
  it('encodes an owner holding a character that would otherwise start a query', async () => {
    const path = await newRepo('https://github.com/ow?ner/repo')
    await writeConfig([{ id: 'a', name: 'odd', path }])
    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.com/ow%3Fner.png' })
  })

  it('omits a repository with no origin remote', async () => {
    const path = await newRepo(null)
    await writeConfig([{ id: 'a', name: 'steward', path }])
    expect(await readWorkspaceLogos()).toEqual({})
  })

  it('omits a folder that is not a repository', async () => {
    const path = await mkdtemp(join(root, 'plain-'))
    await writeConfig([{ id: 'a', name: 'notes', path }])
    expect(await readWorkspaceLogos()).toEqual({})
  })

  it('omits a remote that parses to nothing', async () => {
    const path = await newRepo('/some/local/mirror')
    await writeConfig([{ id: 'a', name: 'mirror', path }])
    expect(await readWorkspaceLogos()).toEqual({})
  })

  // The rail already gives a worktree an icon of its own, and a worktree shares its parent's remote.
  it('omits a worktree, remote and all', async () => {
    const parent = await newRepo('git@github.com:acme/steward.git')
    const child = await newRepo('git@github.com:acme/steward.git')
    await writeConfig([
      { id: 'a', name: 'steward', path: parent },
      { id: 'a1', name: 'fix-thing', path: child, parentID: 'a' },
    ])
    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.com/acme.png' })
  })

  // The sidebar's own rule (`rootWorkspaces`): a workspace whose `parentID` names nothing is drawn as
  // a root, so it gets a rail row. With a plain `parentID === null` test it was the one row that could
  // never have a logo.
  it('includes a workspace whose parentID resolves to nothing, which the sidebar draws as a root', async () => {
    const path = await newRepo('git@github.com:acme/steward.git')
    await writeConfig([{ id: 'orphan', name: 'steward', path, parentID: 'gone' }])
    expect(await readWorkspaceLogos()).toEqual({ orphan: 'https://github.com/acme.png' })
  })

  it('omits an archived workspace', async () => {
    const path = await newRepo('git@github.com:acme/steward.git')
    await writeConfig([{ id: 'a', name: 'steward', path, archivedAt: 1 }])
    expect(await readWorkspaceLogos()).toEqual({})
  })

  it('is empty when the config does not parse', async () => {
    await writeFile(join(configDir, 'workspaces.json'), 'not json')
    expect(await readWorkspaceLogos()).toEqual({})
  })
})
