import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentSummary, greeting, HomeView, workspaceStats } from '../../../src/renderer/home.ts'
import type { TerminalState } from '../../../src/shared/session.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { workspace } from '../helpers/workspace.ts'
import { getByText, nameOf, roleOf } from '../helpers/query.ts'

describe('workspaceStats', () => {
  it('counts what the sidebar draws: roots, their live worktrees, and the parked flag', () => {
    const stats = workspaceStats([
      workspace({ id: 'a', parked: true }),
      workspace({ id: 'b' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a', parked: true }),
      workspace({ id: 'a3', parentID: 'a', archivedAt: 5, parked: true }),
      // Its parent is gone, so the sidebar draws it as a root.
      workspace({ id: 'orphan', parentID: 'gone' }),
    ])

    expect(stats).toEqual({ workspaces: 3, worktrees: 2, parked: 2 })
  })

  // Only a hand edit archives a root, and the sidebar draws it anyway, with its live worktrees under it.
  it('counts a root archived by hand, and its live worktree as a worktree', () => {
    const stats = workspaceStats([
      workspace({ id: 'a', archivedAt: 5 }),
      workspace({ id: 'a1', parentID: 'a' }),
    ])

    expect(stats).toEqual({ workspaces: 1, worktrees: 1, parked: 0 })
  })
})

describe('greeting and agentSummary', () => {
  it('greets by the account name, with a capital, and with no name when there is none', () => {
    expect(greeting(9, 'adi')).toBe('Good morning, Adi')
    expect(greeting(20, '')).toBe('Good evening')
  })

  it('greets by the hour', () => {
    expect([0, 11, 12, 17, 18, 23].map((hour) => greeting(hour))).toEqual([
      'Good morning',
      'Good morning',
      'Good afternoon',
      'Good afternoon',
      'Good evening',
      'Good evening',
    ])
  })

  it('counts the working agents, and adds the waiting ones only when there are some', () => {
    expect(agentSummary(0, 0)).toBe('No agent is working')
    expect(agentSummary(1, 0)).toBe('1 agent working')
    expect(agentSummary(3, 2)).toBe('3 agents working · 2 waiting for your answer')
  })
})

describe('HomeView', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.replaceChildren()
  })

  const state = (working: string[], attention: string[] = []): TerminalState => ({ running: working, attention, working, done: [], messages: {} })
  let push: (state: TerminalState) => void
  let answer: (state: TerminalState) => void

  function makeHome(): HomeView {
    vi.stubGlobal(
      'steward',
      stubStewardApi({
        workspaces: { read: () => Promise.resolve({ ok: true, workspaces: [workspace({ id: 'a' })] }) },
        terminals: {
          state: () => new Promise((resolve) => (answer = resolve)),
          onState: (listener) => {
            push = listener
            return () => undefined
          },
        },
      }),
    )
    return new HomeView(() => undefined, () => undefined)
  }
  const valueEl = (home: HomeView, label: string): Element | null | undefined =>
    [...home.el.querySelectorAll('dt')].find((dt) => dt.textContent === label)?.nextElementSibling
  const value = (home: HomeView, label: string): string | null | undefined => valueEl(home, label)?.textContent
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }

  it('shows the working and waiting agents from the first read of the terminal state', async () => {
    const home = makeHome()
    expect(value(home, 'Agents working')).toBe('0')
    expect(valueEl(home, 'Agents working')?.hasAttribute('data-live')).toBe(false)
    answer(state(['a', 'b'], ['c']))
    await settle()
    expect(value(home, 'Agents working')).toBe('2')
    expect(getByText(home.el, '2 agents working · 1 waiting for your answer').tagName).toBe('P')
    expect(valueEl(home, 'Agents working')?.hasAttribute('data-live')).toBe(true)
    home.dispose()
  })

  it('groups the settings by what they are for', () => {
    const home = makeHome()
    const settings = home.el.querySelector('[aria-label="Steward Settings"]')!
    const order = [...settings.querySelectorAll('*')]
      .filter((el) => el.tagName === 'H3' || roleOf(el) === 'textbox')
      .map((el) => (el.tagName === 'H3' ? `# ${el.textContent}` : nameOf(el)))
    expect(order).toEqual([
      '# Claude',
      'Default Claude Command',
      '# Sent to Claude',
      'Issue Command',
      'Pull Request Command',
      'Handover Command',
      '# Tasks',
      'Tasks Folder',
    ])
    home.dispose()
  })

  it('keeps a push that came before the first read answered', async () => {
    const home = makeHome()
    push(state(['a']))
    expect(value(home, 'Agents working')).toBe('1')
    answer(state(['a', 'b', 'c']))
    await settle()
    expect(value(home, 'Agents working')).toBe('1')
    home.dispose()
  })
})
