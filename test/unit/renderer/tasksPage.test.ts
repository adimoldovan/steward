import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { changedFields, orderedTasks, TasksPageView } from '../../../src/renderer/tasksPage.ts'
import type { Task, TaskChanges } from '../../../src/shared/tasks.ts'

const task = (overrides: Partial<Task> = {}): Task => ({ id: 1, project: 'w1', name: 'First', description: '', status: 'todo', ...overrides })
const workspace = (id: string, name: string, parentID: string | null = null, archivedAt: number | null = null) => ({
  id,
  name,
  path: `~/${name}`,
  parentID,
  archivedAt,
})

let tasks: Task[]
let workspaces: ReturnType<typeof workspace>[]
let listFails: boolean
let updates: Array<[number, TaskChanges]>
let deletes: number[]
let createAnswer: string | null
let refusals: string[]
let addAnswer: Task | null | Promise<Task | null>
let adds: number
let view: TasksPageView | undefined

/** Lets the page's reads and the writes behind them settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

async function shown(): Promise<TasksPageView> {
  const made = new TasksPageView((message) => refusals.push(message))
  view = made
  made.el.hidden = false
  document.body.append(made.el)
  made.show()
  await settle()
  return made
}

const row = (id: number): HTMLElement => view!.el.querySelector<HTMLElement>(`[data-testid="task-${id}"]`)!
const emptyText = (): HTMLElement => view!.el.querySelector<HTMLElement>('.my-pulls-section__empty')!
const problem = (): HTMLElement => view!.el.querySelector<HTMLElement>('[role="alert"]')!
const field = <T extends HTMLElement>(selector: string): T => view!.el.querySelector<T>(selector)!
const submit = async (): Promise<void> => {
  field('form').dispatchEvent(new Event('submit', { cancelable: true }))
  await settle()
}

async function menuItem(id: number, label: string): Promise<void> {
  row(id).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
  const item = [...document.querySelectorAll<HTMLElement>('.file-tree-menu__item')].find((el) => el.textContent === label)!
  item.click()
  await settle()
}

beforeEach(() => {
  tasks = [task()]
  workspaces = [workspace('w1', 'project')]
  listFails = false
  updates = []
  deletes = []
  createAnswer = null
  refusals = []
  addAnswer = null
  adds = 0
  vi.stubGlobal('steward', {
    tasks: {
      list: () => (listFails ? Promise.reject(new Error('database is locked')) : Promise.resolve(tasks)),
      add: () => {
        adds += 1
        return Promise.resolve(addAnswer)
      },
      update: (id: number, changes: TaskChanges) => {
        updates.push([id, changes])
        const found = tasks.find((candidate) => candidate.id === id)
        if (found === undefined) return Promise.resolve(null)
        tasks = tasks.map((candidate) => (candidate.id === id ? { ...candidate, ...changes } : candidate))
        return Promise.resolve(tasks.find((candidate) => candidate.id === id))
      },
      delete: (id: number) => {
        deletes.push(id)
        return Promise.resolve(true)
      },
    },
    workspaces: { read: () => Promise.resolve({ ok: true, workspaces }) },
    worktrees: { create: () => Promise.resolve(createAnswer) },
  })
})

afterEach(() => {
  view?.dispose()
  view = undefined
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('orderedTasks', () => {
  it('puts done tasks last and keeps each part in id order', () => {
    const ordered = orderedTasks([task({ id: 3 }), task({ id: 1, status: 'done' }), task({ id: 2, status: 'in-progress' })])
    expect(ordered.map((each) => each.id)).toEqual([2, 3, 1])
  })
})

describe('changedFields', () => {
  it('keeps the fields that differ from the task, and reads a name with spaces around it as the same', () => {
    const fields = { project: 'w1', name: ' First ', description: '' }
    expect(changedFields(task(), fields)).toEqual({})
    expect(changedFields(task(), { project: 'w2', name: 'Other', description: 'why' })).toEqual({ project: 'w2', name: 'Other', description: 'why' })
  })
})

describe('TasksPageView', () => {
  it('reports a database it cannot read, and does not call the list empty', async () => {
    listFails = true
    await shown()
    expect(problem().textContent).toBe('The tasks database gave an error: database is locked')
    expect(problem().hidden).toBe(false)
    expect(refusals).toEqual([])
    expect(emptyText().hidden).toBe(true)
    // Positive control: a read that answers with no tasks does say so.
    listFails = false
    tasks = []
    view!.show()
    await settle()
    expect(emptyText().hidden).toBe(false)
    expect(problem().hidden).toBe(true)
  })

  it('keeps a refused save on the page through a reload', async () => {
    await shown()
    field<HTMLInputElement>('input[aria-label="Name"]').value = 'New task'
    await submit()
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(problem().hidden).toBe(false)
  })

  it('takes one save at a time, and takes the next one after a failure', async () => {
    await shown()
    const button = field<HTMLButtonElement>('button[type="submit"]')
    field<HTMLInputElement>('input[aria-label="Name"]').value = 'New task'
    let fail!: (error: Error) => void
    addAnswer = new Promise((_resolve, reject) => (fail = reject))
    await submit()
    expect(button.disabled).toBe(true)
    await submit()
    expect(adds).toBe(1)
    fail(new Error('database is locked'))
    await settle()
    expect(button.disabled).toBe(false)
    expect(problem().textContent).toContain('database is locked')
    addAnswer = null
    await submit()
    expect(adds).toBe(2)
  })

  it('offers no project that is gone in the add form', async () => {
    workspaces = [...workspaces, workspace('w2', 'other')]
    await shown()
    const project = field<HTMLSelectElement>('select[aria-label="Project"]')
    project.value = 'w2'
    workspaces = [workspace('w1', 'project')]
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect([...project.options].map((option) => option.value)).toEqual(['w1'])
    expect(project.value).toBe('w1')
  })

  it('does not count an archived worktree as made', async () => {
    workspaces = [...workspaces, workspace('w9', 'task-s-1', 'w1', 1_700_000_000)]
    await shown()
    await menuItem(1, 'Open in New Worktree in Background')
    expect(updates).toEqual([])
  })

  it('sets a todo task to in progress only when the worktree was made', async () => {
    await shown()
    await menuItem(1, 'Open in New Worktree in Background')
    expect(updates).toEqual([])

    workspaces = [...workspaces, workspace('w9', 'task-s-1', 'w1')]
    await menuItem(1, 'Open in New Worktree in Background')
    expect(updates).toEqual([[1, { status: 'in-progress' }]])
  })

  it('shows a refusal and leaves the status alone', async () => {
    createAnswer = 'task-s-1 already has a worktree, so nothing was sent to Claude.'
    workspaces = [...workspaces, workspace('w9', 'task-s-1', 'w1')]
    await shown()
    await menuItem(1, 'Implement in New Worktree')
    expect(refusals).toEqual([createAnswer])
    expect(updates).toEqual([])
  })

  it('deletes a task only after the confirmation', async () => {
    const confirm = vi.fn(() => false)
    vi.stubGlobal('confirm', confirm)
    await shown()
    await menuItem(1, 'Delete Task…')
    expect(deletes).toEqual([])
    confirm.mockReturnValue(true)
    await menuItem(1, 'Delete Task…')
    expect(deletes).toEqual([1])
  })

  it('opens a row for editing from the keyboard, and saves without the project when it did not change', async () => {
    tasks = [task({ project: 'gone' })]
    const view = await shown()
    expect(row(1).getAttribute('tabindex')).toBe('0')
    row(1).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    const name = view.el.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    expect(name.value).toBe('First')
    expect(view.el.querySelector<HTMLSelectElement>('select[aria-label="Project"]')!.value).toBe('gone')
    name.value = 'Renamed'
    await submit()
    expect(updates).toEqual([[1, { name: 'Renamed' }]])
  })

  it('sends only what the form changed, so what another program wrote during the edit stays', async () => {
    workspaces = [...workspaces, workspace('w2', 'other')]
    await shown()
    row(1).click()
    tasks = [task({ project: 'w2', description: 'new plan' })]
    window.dispatchEvent(new Event('focus'))
    await settle()
    await submit()
    expect(updates).toEqual([[1, {}]])
    // Positive control: a project the form changed is sent.
    row(1).click()
    field<HTMLSelectElement>('select[aria-label="Project"]').value = 'w1'
    await submit()
    expect(updates[1]).toEqual([1, { project: 'w1' }])
  })

  it('leaves a row alone that was opened while a save ran', async () => {
    tasks = [task(), task({ id: 2, name: 'Second' })]
    await shown()
    const name = field<HTMLInputElement>('input[aria-label="Name"]')
    row(1).click()
    name.value = 'Renamed'
    field('form').dispatchEvent(new Event('submit', { cancelable: true }))
    row(2).click()
    await settle()
    expect(name.value).toBe('Second')
  })

  it('adds one Unknown project option however often the task is opened, and Cancel takes it away', async () => {
    tasks = [task({ project: 'gone' })]
    await shown()
    const options = (): string[] => [...field<HTMLSelectElement>('select[aria-label="Project"]').options].map((option) => option.value)
    row(1).click()
    row(1).click()
    expect(options()).toEqual(['w1', 'gone'])
    field<HTMLButtonElement>('.tasks-form__buttons button[type="button"]').click()
    expect(options()).toEqual(['w1'])
    expect(field<HTMLSelectElement>('select[aria-label="Project"]').value).toBe('w1')
  })

  it('keeps the form and says so when a save is refused, and empties it when the save works', async () => {
    await shown()
    const name = field<HTMLInputElement>('input[aria-label="Name"]')
    name.value = 'New task'
    await submit()
    expect(name.value).toBe('New task')
    expect(problem().textContent).toBe('Not saved. The project must be a workspace, and the task must still be there.')

    addAnswer = task({ id: 2, name: 'New task' })
    await submit()
    expect(name.value).toBe('')
    expect(problem().hidden).toBe(true)
  })

  it('gives focus back to what had it after a redraw: the row, or its status menu', async () => {
    await shown()
    row(1).focus()
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(document.activeElement).toBe(row(1))

    row(1).querySelector('select')!.focus()
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(document.activeElement).toBe(row(1).querySelector('select'))
  })

  it('opens the edit form for Space on the row, and not for a key on its status menu', async () => {
    await shown()
    const name = field<HTMLInputElement>('input[aria-label="Name"]')
    row(1).querySelector('select')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(name.value).toBe('')
    row(1).dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    expect(name.value).toBe('First')
  })

  it('empties the form when its task is gone, and on a reset', async () => {
    tasks = [task(), task({ id: 2, name: 'Second' })]
    const view = await shown()
    const name = field<HTMLInputElement>('input[aria-label="Name"]')
    row(1).click()
    tasks = [task({ id: 2, name: 'Second' })]
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(name.value).toBe('')

    row(2).click()
    expect(name.value).toBe('Second')
    view.reset()
    expect(name.value).toBe('')
    expect(view.el.querySelectorAll('[data-testid]')).toHaveLength(0)
    expect(emptyText().hidden).toBe(true)
    expect(field('button[type="submit"]').textContent).toBe('Add Task')
  })

  it('says so when the task it changes is gone', async () => {
    await shown()
    tasks = []
    const status = row(1).querySelector('select')!
    status.value = 'done'
    status.dispatchEvent(new Event('change'))
    await settle()
    expect(problem().textContent).toBe('That task is gone. Another program deleted it.')
  })
})
