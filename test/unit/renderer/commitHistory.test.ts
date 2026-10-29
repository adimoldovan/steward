import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommitHistory } from '../../../src/renderer/commitHistory.ts'
import { EMPTY_LOG, type GitCommit, type GitLog } from '../../../src/shared/gitLog.ts'
import type { GitFileStatus } from '../../../src/shared/gitStatus.ts'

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

beforeEach(() => {
  fake = {
    log: vi.fn(() => Promise.resolve(EMPTY_LOG)),
    commitFiles: vi.fn(() => Promise.resolve([file('src/a.ts')])),
  }
  vi.stubGlobal('stewardx', { git: fake })
  onChange = vi.fn<() => void>()
  onOpenCommitDiff = vi.fn<(commit: string, path: string) => void>()
  history = new CommitHistory({ onChange, onOpenCommitDiff, onOpenSource: () => {} })
})

afterEach(() => {
  history.dispose()
  vi.unstubAllGlobals()
})

describe('CommitHistory', () => {
  it('draws one row per commit', async () => {
    fake.log.mockResolvedValue({
      commits: [commit(1, { pushed: false }), commit(2), commit(3)],
      hasMore: false,
      upstream: { name: 'origin/main', hash: hash(2) },
    })
    history.show('a')
    await tick()
    const el = root()!
    expect([...el.querySelectorAll('.commit-row__subject')].map((e) => e.textContent)).toEqual([
      'subject 1',
      'subject 2',
      'subject 3',
    ])
    expect([...el.querySelectorAll('.commit-row__author')].map((e) => e.textContent)).toEqual([
      'author 1',
      'author 2',
      'author 3',
    ])
    expect(el.querySelectorAll('.commit-row__dot--unpushed')).toHaveLength(1)
    expect(el.querySelector(`[data-commit="${hash(1)}"] .commit-row__dot--unpushed`)).not.toBeNull()
    const tags = el.querySelectorAll('.commit-row__tag')
    expect(tags).toHaveLength(1)
    expect(tags[0]?.textContent).toBe('origin/main')
    expect(el.querySelector(`[data-commit="${hash(2)}"] .commit-row__tag`)).not.toBeNull()
    expect(el.querySelector('.changed-files-section__header')?.textContent).toBe('Commits (3)')
    expect(el.querySelector(`[data-commit="${hash(1)}"]`)?.getAttribute('title')).toContain('\n\nsubject 1\n\nbody 1')
    expect(onChange).toHaveBeenCalled()
  })

  it('renders a message as text', async () => {
    fake.log.mockResolvedValue({
      commits: [commit(1, { subject: '<b>x</b>', message: '<b>x</b>' })],
      hasMore: false,
      upstream: null,
    })
    history.show('a')
    await tick()
    const subject = root()!.querySelector('.commit-row__subject')!
    expect(subject.textContent).toBe('<b>x</b>')
    expect(root()!.querySelector('b')).toBeNull()
  })

  it('Load more', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: true, upstream: null })
    history.show('a')
    await tick()
    const more = root()!.querySelector<HTMLElement>('.commit-history__more')!
    expect(more.textContent).toBe('Load more')
    fake.log.mockResolvedValue({ commits: [commit(1), commit(2)], hasMore: false, upstream: null })
    more.click()
    await tick()
    expect(fake.log).toHaveBeenLastCalledWith('a', 100)
    expect(root()!.querySelectorAll('.commit-row')).toHaveLength(2)
    expect(root()!.querySelector('.commit-history__more')).toBeNull()
  })

  it('stops offering Load more before the limit passes what git:log accepts', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: true, upstream: null })
    history.show('a')
    await tick()
    for (let i = 0; i < 300; i++) {
      const more = root()!.querySelector<HTMLElement>('.commit-history__more')
      if (more === null) break
      more.click()
      await tick()
    }
    expect(root()!.querySelector('.commit-history__more')).toBeNull()
    expect(fake.log).toHaveBeenLastCalledWith('a', 10_000)
    expect(Math.max(...fake.log.mock.calls.map((c) => c[1]))).toBe(10_000)
  })

  it('reload keeps limit and expansion', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1), commit(2)], hasMore: true, upstream: null })
    history.show('a')
    await tick()
    root()!.querySelector<HTMLElement>('.commit-history__more')!.click()
    await tick()
    root()!.querySelector<HTMLElement>(`[data-commit="${hash(2)}"]`)!.click()
    await tick()
    expect(root()!.querySelector('.changed-file-row')).not.toBeNull()

    history.reload()
    await tick()
    expect(fake.log).toHaveBeenLastCalledWith('a', 100)
    expect(root()!.querySelector('.changed-file-row')).not.toBeNull()
  })

  it('expand and open', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: false, upstream: null })
    history.show('a')
    await tick()
    const row = (): HTMLElement => root()!.querySelector<HTMLElement>(`[data-commit="${hash(1)}"]`)!
    row().click()
    await tick()
    expect(fake.commitFiles).toHaveBeenCalledTimes(1)
    expect(fake.commitFiles).toHaveBeenCalledWith('a', hash(1))
    const fileRow = root()!.querySelector<HTMLElement>('.changed-file-row')!
    expect(fileRow.dataset['side']).toBe('commit')
    fileRow.click()
    expect(onOpenCommitDiff).toHaveBeenCalledWith(hash(1), 'src/a.ts')

    row().click()
    expect(root()!.querySelector('.changed-file-row')).toBeNull()
    row().click()
    await tick()
    expect(root()!.querySelector('.changed-file-row')).not.toBeNull()
    expect(fake.commitFiles).toHaveBeenCalledTimes(1)
  })

  it('keeps a file read that a reload overtakes', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: false, upstream: null })
    history.show('a')
    await tick()
    let resolveFiles!: (files: readonly GitFileStatus[]) => void
    fake.commitFiles.mockImplementationOnce(() => new Promise((resolve) => (resolveFiles = resolve)))
    root()!.querySelector<HTMLElement>('.commit-row')!.click()
    history.reload()
    resolveFiles([file('src/a.ts')])
    await tick()
    expect(root()!.querySelector('.changed-file-row')).not.toBeNull()
  })

  it('un-expands and does not cache when the file read fails', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: false, upstream: null })
    history.show('a')
    await tick()
    fake.commitFiles.mockResolvedValueOnce(null)
    root()!.querySelector<HTMLElement>('.commit-row')!.click()
    await tick()
    expect(root()!.querySelector('.commit-row')!.getAttribute('aria-expanded')).toBe('false')
    root()!.querySelector<HTMLElement>('.commit-row')!.click()
    await tick()
    expect(fake.commitFiles).toHaveBeenCalledTimes(2)
    expect(root()!.querySelector('.changed-file-row')).not.toBeNull()
  })

  it('is keyboard reachable', async () => {
    fake.log.mockResolvedValue({ commits: [commit(1)], hasMore: true, upstream: null })
    history.show('a')
    await tick()
    const row = root()!.querySelector<HTMLElement>('.commit-row')!
    expect(row.getAttribute('role')).toBe('button')
    expect(row.tabIndex).toBe(0)
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(fake.commitFiles).toHaveBeenCalledTimes(1)
  })

  it('drops a stale answer', async () => {
    let resolveA!: (log: GitLog) => void
    fake.log.mockImplementationOnce(() => new Promise<GitLog>((resolve) => (resolveA = resolve)))
    history.show('a')
    fake.log.mockResolvedValueOnce({ commits: [commit(2)], hasMore: false, upstream: null })
    history.show('b')
    resolveA({ commits: [commit(1)], hasMore: false, upstream: null })
    await tick()
    const subjects = [...root()!.querySelectorAll('.commit-row__subject')].map((e) => e.textContent)
    expect(subjects).toEqual(['subject 2'])
  })

  it('draws nothing for an empty log', async () => {
    history.show('a')
    await tick()
    expect(history.element()).toBeNull()
  })
})
