import { describe, expect, it } from 'vitest'
import { parse, toWebURL } from '../../../src/shared/githubRemoteURL.ts'

describe('parse — accepted forms', () => {
  it.each([
    ['git@github.com:adimoldovan/steward.git', 'SCP form, common case'],
    ['git@github.com:adimoldovan/steward', 'SCP form, no .git'],
    ['https://github.com/adimoldovan/steward.git', 'HTTPS, .git stripped'],
    ['https://github.com/adimoldovan/steward/', 'HTTPS, trailing slash stripped'],
    ['ssh://git@github.com/adimoldovan/steward.git', 'ssh:// URL form'],
    ['git://github.com/adimoldovan/steward.git', 'git:// scheme, same URL branch'],
    ['ssh://git@github.com:22/adimoldovan/steward.git', 'explicit port dropped'],
    ['http://github.com/adimoldovan/steward.git', 'scheme upgraded to https (host/owner/repo unaffected)'],
    ['  git@github.com:adimoldovan/steward.git\n', 'surrounding whitespace/newlines trimmed'],
    ['https://github.com/adimoldovan/steward.git/', 'F1: trailing slash after .git — cleanup order strips both'],
    ['whatever://github.com/adimoldovan/steward.git', 'F4: an unrecognized scheme still parses — only "://" matters'],
  ])('%s (%s)', (input) => {
    expect(parse(input)).toEqual({ host: 'github.com', owner: 'adimoldovan', repo: 'steward' })
  })

  it('F3: an ordinary enterprise host with a dot and a hyphen still parses', () => {
    expect(parse('git@git-hub.example-co.com:team/project.git')).toEqual({
      host: 'git-hub.example-co.com',
      owner: 'team',
      repo: 'project',
    })
  })
})

describe('parse — rejected forms', () => {
  it.each([
    ['', 'empty'],
    ['   ', 'whitespace-only'],
    ['git@github.com:steward.git', 'host but no owner/repo — only one path segment'],
    ['https://github.com/adimoldovan', 'only one path segment'],
    ['steward', 'no : and no :// at all'],
    ['https://github.com', 'URL form with no / after the host at all'],
    [':owner/repo', 'F2: empty host, with two valid path segments — reaches the host === \'\' half'],
  ])('%s (%s)', (input) => {
    expect(parse(input)).toBeNull()
  })

  it('rejects a 3-segment path (GitLab-style group/subgroup/repo) rather than truncating it', () => {
    expect(parse('git@github.com:group/subgroup/repo.git')).toBeNull()
  })

  it.each([
    ['git@my host:owner/repo.git', 'F3: a space in the host'],
    ['git@github.com:ow ner/repo.git', 'F3: a space in the owner'],
    ['git@github.com:owner/re po.git', 'F3: a space in the repo'],
  ])('%s (%s)', (input) => {
    expect(parse(input)).toBeNull()
  })
})

// `parse` used to refuse only whitespace and control characters in the host, so `https://a?b/o/r`
// re-parsed as host `a`. That output reaches `shell.openExternal` and the avatar fetch, so a
// cloned repository's `.git/config` could aim both at a host of its choosing.
describe('a host that is not a hostname', () => {
  it.each([
    ['https://a?b/owner/repo', 'a query character'],
    ['https://a#b/owner/repo', 'a fragment character'],
    ['https://a\\b/owner/repo', 'a backslash'],
    ['https://a@b?c/owner/repo', 'a query character after userinfo'],
    ['git@a?b:owner/repo.git', 'a query character in an scp-style remote'],
  ])('is refused: %s (%s)', (input) => {
    expect(parse(input)).toBeNull()
  })

  // The positive control: the hostname shapes a real remote uses still parse, so the guard above
  // is refusing the character and not the whole check.
  it.each([
    'https://github.com/owner/repo.git',
    'git@git-hub.example-co.com:owner/repo.git',
    'https://192.168.1.10/owner/repo.git',
    'ssh://git@github.com:22/owner/repo.git',
  ])('still accepts %s', (input) => {
    expect(parse(input)).not.toBeNull()
  })
})

// `Open on GitHub` hands this URL to a real browser. The host is a hostname by the parse, so a `?`
// can no longer redirect it — but unencoded it would still name a different page than the repository.
describe('toWebURL', () => {
  it('encodes an owner or repo holding a character that would otherwise start a query', () => {
    expect(toWebURL({ host: 'github.com', owner: 'ow?ner', repo: 'repo' })).toBe('https://github.com/ow%3Fner/repo')
    expect(toWebURL({ host: 'github.com', owner: 'owner', repo: 're#po' })).toBe('https://github.com/owner/re%23po')
  })

  // The positive control: an ordinary name passes through unchanged, so the line above is encoding
  // the character and not mangling every URL.
  it('leaves an ordinary owner and repo untouched', () => {
    expect(toWebURL({ host: 'github.com', owner: 'acme', repo: 'steward' })).toBe(
      'https://github.com/acme/steward',
    )
  })
})
