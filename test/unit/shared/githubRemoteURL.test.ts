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

  it('keeps an enterprise host as-is, not pinned to github.com', () => {
    expect(parse('git@github.example.com:team/project.git')).toEqual({
      host: 'github.example.com',
      owner: 'team',
      repo: 'project',
    })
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

  it('P7-R20: rejects a 3-segment path (GitLab-style group/subgroup/repo) rather than truncating it', () => {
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

describe('toWebURL — P7-R32', () => {
  it('builds https://host/owner/repo from parsed components', () => {
    expect(toWebURL({ host: 'github.com', owner: 'adimoldovan', repo: 'steward' })).toBe('https://github.com/adimoldovan/steward')
  })

  it('is always https regardless of what the remote itself carried — parse already dropped the scheme', () => {
    const fromSSH = parse('ssh://git@github.com:22/adimoldovan/steward.git')
    expect(fromSSH).not.toBeNull()
    expect(toWebURL(fromSSH!)).toBe('https://github.com/adimoldovan/steward')
  })

  it('keeps an enterprise host as-is', () => {
    expect(toWebURL({ host: 'github.example.com', owner: 'team', repo: 'project' })).toBe('https://github.example.com/team/project')
  })
})
