import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GitResult } from '../../../src/main/git.ts'
import { parseRemote, repoURL, resolveOrigin } from '../../../src/main/githubRemote.ts'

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

  // F2/F9: a leading slash or a trailing slash alone is masked by the empty-component filter
  // below (`https://github.com//a8c/steward/` parses the same with or without either strip), so
  // neither pins anything on its own — both are kept for parity with the Swift. The trailing-slash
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

  // P7-R20: a truncated owner/repo names a different repository, so the browse link refuses it.
  it('refuses a path with more than two components rather than truncating it', () => {
    expect(parseRemote('https://github.com/a8c/steward/extra/nesting')).toBeNull()
    expect(parseRemote('git@gitlab.com:group/subgroup/repo.git')).toBeNull()
  })

  // P7-R31: refused, not cleaned — a sanitised name would still be a guess at the repository.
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
