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
    expect(parseRemote('git@github.com:a8c/steward.git')).toBe('https://github.com/a8c/steward')
  })

  it('parses https, with no .git suffix to strip', () => {
    expect(parseRemote('https://github.com/a8c/steward')).toBe('https://github.com/a8c/steward')
  })

  it('parses ssh:// with an explicit port, dropping the port', () => {
    expect(parseRemote('ssh://git@github.com:22/a8c/steward.git')).toBe('https://github.com/a8c/steward')
  })

  it('parses git://, with no user to strip', () => {
    expect(parseRemote('git://github.com/a8c/steward.git')).toBe('https://github.com/a8c/steward')
  })

  // The host is kept as-is, not pinned to github.com, so a GitHub Enterprise remote resolves.
  it('keeps a non-github.com host as-is (GitHub Enterprise)', () => {
    expect(parseRemote('git@github.example.com:a8c/steward.git')).toBe('https://github.example.com/a8c/steward')
  })

  // A leading slash or a trailing slash alone is masked by the empty-component filter below
  // (`https://github.com//a8c/steward/` parses the same with or without either strip), so neither
  // pins anything on its own. The trailing-slash
  // strip *is* load-bearing when a `.git` suffix sits behind it: only the strip lets the following
  // `.endsWith('.git')` check see the suffix at all.
  it('strips a leading and a trailing slash where neither changes the result (parity, not a pinned rule)', () => {
    expect(parseRemote('https://github.com//a8c/steward/')).toBe('https://github.com/a8c/steward')
  })

  // MUTATION: dropping the trailing-slash strip leaves `.git` invisible behind the slash, so the
  // suffix survives into the URL instead of being cut.
  it('strips a trailing slash that sits after .git, so the .git suffix is still seen and cut', () => {
    expect(parseRemote('git@github.com:a8c/steward.git/')).toBe('https://github.com/a8c/steward')
  })

  // A truncated owner/repo names a different repository, so the browse link refuses it.
  it('refuses a path with more than two components rather than truncating it', () => {
    expect(parseRemote('https://github.com/a8c/steward/extra/nesting')).toBeNull()
    expect(parseRemote('git@gitlab.com:group/subgroup/repo.git')).toBeNull()
  })

  // Refused, not cleaned — a sanitised name would still be a guess at the repository.
  it('refuses a host, owner or repo holding whitespace or a control character', () => {
    expect(parseRemote('git@github.com:a8c/ste ward.git')).toBeNull()
    expect(parseRemote('git@github.com:a\tc/steward.git')).toBeNull()
    expect(parseRemote('https://git\u0001hub.com/a8c/steward')).toBeNull()
  })

  it('builds https from an http remote', () => {
    expect(parseRemote('http://github.com/a8c/steward.git')).toBe('https://github.com/a8c/steward')
  })

  it('returns null for an empty string', () => {
    expect(parseRemote('   ')).toBeNull()
  })

  it('returns null for a string with no scheme and no colon at all', () => {
    expect(parseRemote('just-a-local-path')).toBeNull()
  })

  it('returns null when the path has fewer than two components', () => {
    expect(parseRemote('git@github.com:a8c')).toBeNull()
  })

  it('returns null for an empty host', () => {
    expect(parseRemote('https:///a8c/steward')).toBeNull()
  })
})

describe('resolveOrigin', () => {
  it('parses stdout on a clean exit', () => {
    expect(resolveOrigin(gitResult({ status: 0, stdout: Buffer.from('git@github.com:a8c/steward.git\n') }))).toBe(
      'https://github.com/a8c/steward',
    )
  })

  // MUTATION: dropping the status check (parsing stdout regardless of exit code) reddens this —
  // the stdout here is a perfectly parseable remote, so only the status check can reject it.
  it('is null on a non-zero exit, even when stdout happens to hold a parseable remote', () => {
    expect(
      resolveOrigin(gitResult({ status: 128, stdout: Buffer.from('git@github.com:a8c/steward.git\n') })),
    ).toBeNull()
  })

  it('is null when a clean exit prints an unrecognisable remote', () => {
    expect(resolveOrigin(gitResult({ status: 0, stdout: Buffer.from('not a remote\n') }))).toBeNull()
  })
})

let repo: string
let bare: string

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'stewardx-githubremote-repo-'))
  execFileSync('/usr/bin/git', ['init', '--quiet'], { cwd: repo })
  bare = await mkdtemp(join(tmpdir(), 'stewardx-githubremote-bare-'))
})

afterEach(async () => {
  await rm(repo, { recursive: true, force: true })
  await rm(bare, { recursive: true, force: true })
})

describe('repoURL', () => {
  it('resolves the parsed origin remote of a real repository', async () => {
    execFileSync('/usr/bin/git', ['remote', 'add', 'origin', 'git@github.com:a8c/steward.git'], { cwd: repo })
    expect(await repoURL(repo)).toBe('https://github.com/a8c/steward')
  })

  it('is null when the repository has no origin remote', async () => {
    expect(await repoURL(repo)).toBeNull()
  })

  it('is null for a directory that is not a repository', async () => {
    expect(await repoURL(bare)).toBeNull()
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
    root = await mkdtemp(join(tmpdir(), 'stewardx-logos-'))
    configDir = join(root, 'config')
    await mkdir(configDir, { recursive: true })
    process.env.STEWARDX_CONFIG_DIR = configDir
  })

  afterEach(async () => {
    delete process.env.STEWARDX_CONFIG_DIR
    await rm(root, { recursive: true, force: true })
  })

  it("builds the owner avatar URL from the remote's own host", async () => {
    const path = await newRepo('git@github.com:automattic/steward.git')
    await writeConfig([{ id: 'a', name: 'steward', path }])
    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.com/automattic.png' })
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
    const parent = await newRepo('git@github.com:automattic/steward.git')
    const child = await newRepo('git@github.com:automattic/steward.git')
    await writeConfig([
      { id: 'a', name: 'steward', path: parent },
      { id: 'a1', name: 'fix-thing', path: child, parentID: 'a' },
    ])
    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.com/automattic.png' })
  })

  // The sidebar's own rule (`rootWorkspaces`): a workspace whose `parentID` names nothing is drawn as
  // a root, so it gets a rail row. With a plain `parentID === null` test it was the one row that could
  // never have a logo.
  it('includes a workspace whose parentID resolves to nothing, which the sidebar draws as a root', async () => {
    const path = await newRepo('git@github.com:automattic/steward.git')
    await writeConfig([{ id: 'orphan', name: 'steward', path, parentID: 'gone' }])
    expect(await readWorkspaceLogos()).toEqual({ orphan: 'https://github.com/automattic.png' })
  })

  it('omits an archived workspace', async () => {
    const path = await newRepo('git@github.com:automattic/steward.git')
    await writeConfig([{ id: 'a', name: 'steward', path, archivedAt: 1 }])
    expect(await readWorkspaceLogos()).toEqual({})
  })

  it('is empty when the config does not parse', async () => {
    await writeFile(join(configDir, 'workspaces.json'), 'not json')
    expect(await readWorkspaceLogos()).toEqual({})
  })

  // `config:changed` fires on every write to `workspaces.json` — a rename, a reorder, a group
  // change — and re-spawning git for every workspace on each one buys nothing. Observed through the
  // answer rather than a spy: the remote is deleted between the two reads, so only a cache can make
  // the second one still hold it.
  it('does not re-read a path it has already answered for', async () => {
    const path = await newRepo('git@github.com:automattic/steward.git')
    await writeConfig([{ id: 'a', name: 'steward', path }])
    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.com/automattic.png' })

    execFileSync('/usr/bin/git', ['remote', 'remove', 'origin'], { cwd: path })
    expect(await readWorkspaceLogos()).toEqual({ a: 'https://github.com/automattic.png' })
  })
})
