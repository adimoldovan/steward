import { describe, expect, it } from 'vitest'
import { parse } from '../../src/shared/githubRemoteURL.ts'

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
})

describe('parse — rejected forms', () => {
  it.each([
    ['', 'empty'],
    ['   ', 'whitespace-only'],
    ['git@github.com:steward.git', 'host but no owner/repo — only one path segment'],
    ['https://github.com/adimoldovan', 'only one path segment'],
    ['steward', 'no : and no :// at all'],
    ['https://github.com', 'URL form with no / after the host at all'],
  ])('%s (%s)', (input) => {
    expect(parse(input)).toBeNull()
  })

  it('P7-R20: rejects a 3-segment path (GitLab-style group/subgroup/repo) rather than truncating it', () => {
    expect(parse('git@github.com:group/subgroup/repo.git')).toBeNull()
  })
})
