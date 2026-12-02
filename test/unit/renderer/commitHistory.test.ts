import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommitHistory, relativeTime } from '../../../src/renderer/commitHistory.ts'
import { EMPTY_LOG, type GitCommit, type GitLog } from '../../../src/shared/gitLog.ts'
import type { GitFileStatus } from '../../../src/shared/gitStatus.ts'
import { getByRole, getByText, queryAllByRole, queryAllByText, queryByRole } from '../helpers/query.ts'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
const hash = (n: number): string => String(n).repeat(40).slice(0, 40)

function commit(n: number, overrides: Partial<GitCommit> = {}): GitCommit {
  return {
    hash: hash(n),
    subject: `subject ${n}`,
    message: `subject ${n}\n\nbody ${n}`,
    author: `author ${n}`,
    date: '2026-01-02T03:04:05+00:00',
    pushed: true,
    tags: [],
    branchOnly: false,
    ...overrides,
  }
}

function file(path: string): GitFileStatus {
  return { kind: 'modified', path, originalPath: null, pathIsValid: true }
}

interface Fake {
  log: ReturnType<typeof vi.fn<(id: string, limit: number) => Promise<GitLog>>>
  commitFiles: ReturnType<typeof vi.fn<(id: string, commit: string) => Promise<readonly GitFileStatus[] | null>>>
}

let fake: Fake
let onChange: ReturnType<typeof vi.fn<() => void>>
let onOpenCommitDiff: ReturnType<typeof vi.fn<(commit: string, path: string) => void>>
let history: CommitHistory

function root(): HTMLElement | null {
  return history.element()
}

function commitRow(el: HTMLElement, n: number): HTMLElement {
  return getByRole(el, 'button', { name: new RegExp(`${hash(n).slice(0, 7)}$`) })
}

/** Each ref pill as `[kind, name]`. */
function refs(el: HTMLElement): Array<[string | undefined, string | null]> {
  return [...el.querySelectorAll<HTMLElement>('[data-ref]')].map((pill) => [pill.dataset.ref, pill.textContent])
}

const FILE_ROW = '[data-path="src/a.ts"]'

beforeEach(() => {
  fake = {
    log: vi.fn(() => Promise.resolve(EMPTY_LOG)),
    commitFiles: vi.fn(() => Promise.resolve([file('src/a.ts')])),
  }
  vi.stubGlobal('steward', { git: fake })
  onChange = vi.fn<() => void>()
  onOpenCommitDiff = vi.fn<(commit: string, path: string) => void>()
  history = new CommitHistory({ onChange, onOpenCommitDiff, onOpenSource: () => {} })
})

afterEach(() => {
  history.dispose()
  vi.unstubAllGlobals()
})

describe('relativeTime', () => {
  const now = Date.parse('2026-10-29T12:00:00Z')
  const en = new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' })
  it('picks the largest whole unit', () => {
    expect(relativeTime('2026-10-29T11:59:30Z', now, en)).toBe('30 sec. ago')
    expect(relativeTime('2026-10-29T12:00:00Z', now, en)).toBe('now')
    expect(relativeTime('2026-10-29T09:00:00Z', now, en)).toBe('3 hr. ago')
    expect(relativeTime('2026-10-27T12:00:00Z', now, en)).toBe('2 days ago')
    expect(relativeTime('2024-10-29T12:00:00Z', now, en)).toBe('2 yr. ago')
  })
  it('an unreadable date gives nothing', () => {
    expect(relativeTime('garbage', now)).toBe('')
  })
})

describe('CommitHistory', () => {
  it('second line holds author, time and short hash', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: false, upstream: null, base: null })
    history.show('a')
    await tick()
    expect(getByText(commitRow(root()!, 1), new RegExp(`^author 1·.+·${hash(1).slice(0, 7)}$`))).not.toBeNull()
  })

  it('names the refs that point at a commit on its row', async () => {
    fake.log.mockResolvedValue({
      commits: [commit(1, { tags: ['v1.0'] }), commit(2)],
      hasMore: false,
      upstream: { name: 'origin/feat', hash: hash(1) },
      base: { name: 'origin/main', hash: hash(2) },
    })
    history.show('a')
    await tick()
    const el = root()!
    expect(getByText(commitRow(el, 1), 'origin/feat')).not.toBeNull()
    expect(getByText(commitRow(el, 1), 'v1.0')).not.toBeNull()
    expect(getByText(commitRow(el, 2), 'origin/main')).not.toBeNull()
  })

  it('says in the tooltip when a commit is only on this branch', async () => {
    fake.log.mockResolvedValue({
      commits: [commit(1, { branchOnly: true }), commit(2, { branchOnly: false })],
      hasMore: false,
      upstream: null,
      base: { name: 'origin/main', hash: hash(2) },
    })
    history.show('a')
    await tick()
    expect(commitRow(root()!, 1).title).toContain('Only on this branch')
    expect(commitRow(root()!, 2).title).not.toContain('Only on this branch')
  })

  // `changedFiles.css` dims an inherited row from this attribute alone.
  it('marks a commit inherited from the base, and none without a base', async () => {
    const commits = [commit(1, { branchOnly: true }), commit(2, { branchOnly: false })]
    fake.log.mockResolvedValue({ commits, hasMore: false, upstream: null, base: { name: 'origin/main', hash: hash(2) } })
    history.show('a')
    await tick()
    expect(commitRow(root()!, 1).hasAttribute('data-inherited')).toBe(false)
    expect(commitRow(root()!, 2).hasAttribute('data-inherited')).toBe(true)

    fake.log.mockResolvedValue({ commits, hasMore: false, upstream: null, base: null })
    history.show('b')
    await tick()
    expect(commitRow(root()!, 2).hasAttribute('data-inherited')).toBe(false)
  })

  it('a base equal to the upstream draws one pill', async () => {
    const tip = { name: 'origin/main', hash: hash(1) }
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: false, upstream: tip, base: tip })
    history.show('a')
    await tick()
    expect(refs(root()!)).toEqual([['upstream', 'origin/main']])
  })

  describe('with one unpushed commit of three', () => {
    beforeEach(async () => {
      fake.log.mockResolvedValue({
        commits: [commit(1, { pushed: false }), commit(2), commit(3)],
        hasMore: false,
        upstream: { name: 'origin/main', hash: hash(2) },
        base: null,
      })
      history.show('a')
      await tick()
    })

    it('draws one row per commit', () => {
      const el = root()!
      expect(queryAllByText(el, /^subject \d$/).map((e) => e.textContent)).toEqual([
        'subject 1',
        'subject 2',
        'subject 3',
      ])
      expect(queryAllByText(el, /^author \d$/).map((e) => e.textContent)).toEqual([
        'author 1',
        'author 2',
        'author 3',
      ])
      expect(commitRow(el, 1).getAttribute('title')).toContain('\n\nsubject 1\n\nbody 1')
      expect(onChange).toHaveBeenCalled()
    })

    // The unpushed dot is drawn by CSS from this attribute alone.
    it('marks the unpushed commit, and only it', () => {
      const el = root()!
      expect(el.querySelectorAll('[data-unpushed]')).toHaveLength(1)
      expect(commitRow(el, 1).hasAttribute('data-unpushed')).toBe(true)
    })

    it('counts the commits in the header', () => {
      expect(getByRole(root()!, 'button', { name: 'Commit history (3)' })).not.toBeNull()
    })
  })

  it('renders a message as text', async () => {
    fake.log.mockResolvedValue({
      commits: [commit(1, { subject: '<b>x</b>', message: '<b>x</b>' })],
      hasMore: false,
      upstream: null,
      base: null,
    })
    history.show('a')
    await tick()
    expect(getByText(root()!, '<b>x</b>')).not.toBeNull()
    expect(root()!.querySelector('b')).toBeNull()
  })

  it('Load more', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: true, upstream: null, base: null })
    history.show('a')
    await tick()
    const more = getByRole(root()!, 'button', { name: 'Load more' })
    fake.log.mockResolvedValue({ commits: [commit(1), commit(2)], hasMore: false, upstream: null, base: null })
    more.click()
    await tick()
    expect(fake.log).toHaveBeenLastCalledWith('a', 100)
    expect(root()!.querySelectorAll('[data-commit]')).toHaveLength(2)
    expect(queryByRole(root()!, 'button', { name: 'Load more' })).toBeNull()
  })

  it('stops offering Load more before the limit passes what git:log accepts', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: true, upstream: null, base: null })
    history.show('a')
    await tick()
    for (let i = 0; i < 300; i++) {
      const more = queryByRole(root()!, 'button', { name: 'Load more' })
      if (more === null) break
      more.click()
      await tick()
    }
    expect(queryByRole(root()!, 'button', { name: 'Load more' })).toBeNull()
    expect(fake.log).toHaveBeenLastCalledWith('a', 10_000)
    expect(Math.max(...fake.log.mock.calls.map((c) => c[1]))).toBe(10_000)
  })

  it('reload keeps limit and expansion', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1), commit(2)], hasMore: true, upstream: null, base: null })
    history.show('a')
    await tick()
    getByRole(root()!, 'button', { name: 'Load more' }).click()
    await tick()
    commitRow(root()!, 2).click()
    await tick()
    expect(root()!.querySelector(FILE_ROW)).not.toBeNull()

    history.reload()
    await tick()
    expect(fake.log).toHaveBeenLastCalledWith('a', 100)
    expect(root()!.querySelector(FILE_ROW)).not.toBeNull()
  })

  it('expand and open', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: false, upstream: null, base: null })
    history.show('a')
    await tick()
    const row = (): HTMLElement => commitRow(root()!, 1)
    row().click()
    await tick()
    expect(fake.commitFiles).toHaveBeenCalledTimes(1)
    expect(fake.commitFiles).toHaveBeenCalledWith('a', hash(1))
    const fileRow = root()!.querySelector<HTMLElement>(FILE_ROW)!
    fileRow.click()
    expect(onOpenCommitDiff).toHaveBeenCalledWith(hash(1), 'src/a.ts')

    row().click()
    expect(root()!.querySelector(FILE_ROW)).toBeNull()
    row().click()
    await tick()
    expect(root()!.querySelector(FILE_ROW)).not.toBeNull()
    expect(fake.commitFiles).toHaveBeenCalledTimes(1)
  })

  it('keeps a file read that a reload overtakes', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: false, upstream: null, base: null })
    history.show('a')
    await tick()
    let resolveFiles!: (files: readonly GitFileStatus[]) => void
    fake.commitFiles.mockImplementationOnce(() => new Promise((resolve) => (resolveFiles = resolve)))
    commitRow(root()!, 1).click()
    history.reload()
    resolveFiles([file('src/a.ts')])
    await tick()
    expect(root()!.querySelector(FILE_ROW)).not.toBeNull()
  })

  it('draws no file list until the files arrive, nor for a commit with none', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1), commit(2)], hasMore: false, upstream: null, base: null })
    history.show('a')
    await tick()
    let resolveFiles!: (files: readonly GitFileStatus[]) => void
    fake.commitFiles.mockImplementationOnce(() => new Promise((resolve) => (resolveFiles = resolve)))
    commitRow(root()!, 1).click()
    await tick()
    expect(queryByRole(root()!, 'list', { name: /^Files in / })).toBeNull()
    resolveFiles([file('src/a.ts')])
    await tick()
    expect(getByRole(root()!, 'list', { name: /^Files in / })).not.toBeNull()

    fake.commitFiles.mockResolvedValueOnce([])
    commitRow(root()!, 2).click()
    await tick()
    expect(queryAllByRole(root()!, 'list', { name: /^Files in / })).toHaveLength(1)
  })

  it('un-expands and does not cache when the file read fails', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: false, upstream: null, base: null })
    history.show('a')
    await tick()
    fake.commitFiles.mockResolvedValueOnce(null)
    commitRow(root()!, 1).click()
    await tick()
    expect(commitRow(root()!, 1).getAttribute('aria-expanded')).toBe('false')
    commitRow(root()!, 1).click()
    await tick()
    expect(fake.commitFiles).toHaveBeenCalledTimes(2)
    expect(root()!.querySelector(FILE_ROW)).not.toBeNull()
  })

  it('is keyboard reachable', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: true, upstream: null, base: null })
    history.show('a')
    await tick()
    const row = commitRow(root()!, 1)
    expect(row.tabIndex).toBe(0)
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(fake.commitFiles).toHaveBeenCalledTimes(1)
  })

  it('drops a stale answer', async () => {
    let resolveA!: (log: GitLog) => void
    fake.log.mockImplementationOnce(() => new Promise<GitLog>((resolve) => (resolveA = resolve)))
    history.show('a')
    fake.log.mockResolvedValueOnce({ commits: [commit(2)], hasMore: false, upstream: null, base: null })
    history.show('b')
    resolveA({ commits: [commit(1)], hasMore: false, upstream: null, base: null })
    await tick()
    const subjects = queryAllByText(root()!, /^subject \d$/).map((e) => e.textContent)
    expect(subjects).toEqual(['subject 2'])
  })

  it('draws nothing for an empty log', async () => {
    history.show('a')
    await tick()
    expect(history.element()).toBeNull()
  })
})
