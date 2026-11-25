import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTOSAVE_DELAY, changedFields, orderedTasks, TasksPageView } from '../../../src/renderer/tasksPage.ts'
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
let updateFails: boolean
let deletes: number[]
let createAnswer: string | null
let refusals: string[]
let addAnswer: Task | null | Promise<Task | null>
let adds: number
let view: TasksPageView | undefined

/** Lets the page's reads and the writes behind them settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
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

/** What a field does when it loses focus after an edit. */
const change = async (el: HTMLElement): Promise<void> => {
  el.dispatchEvent(new Event('change', { bubbles: true }))
  await settle()
}
const nameField = (): HTMLInputElement => field<HTMLInputElement>('input[aria-label="Name"]')
const savedNotice = (): HTMLElement => field('.tasks-detail__saved')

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
  updateFails = false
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
        if (updateFails) return Promise.reject(new Error('database is locked'))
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
  vi.useRealTimers()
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

  it('opens a row from the keyboard, and saves a changed field without the project when it did not change', async () => {
    tasks = [task({ project: 'gone' })]
    const view = await shown()
    expect(row(1).getAttribute('tabindex')).toBe('0')
    row(1).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    const name = nameField()
    expect(name.value).toBe('First')
    expect(view.el.querySelector<HTMLSelectElement>('select[aria-label="Project"]')!.value).toBe('gone')
    expect(field('.tasks-detail__heading').textContent).toBe('s-1')
    expect(field<HTMLButtonElement>('button[type="submit"]').hidden).toBe(true)
    expect(row(1).getAttribute('aria-current')).toBe('true')
    name.value = 'Renamed'
    await change(name)
    expect(updates).toEqual([[1, { name: 'Renamed' }]])
    expect(row(1).textContent).toContain('s-1 Renamed')
    expect(row(1).getAttribute('aria-current')).toBe('true')
  })

  it('saves a while after the last key, shows Saved for a short time, and saves nothing in the add form', async () => {
    await shown()
    vi.useFakeTimers()
    const name = nameField()
    const typed = (text: string): void => {
      name.value = text
      name.dispatchEvent(new Event('input', { bubbles: true }))
    }
    typed('New')
    vi.advanceTimersByTime(AUTOSAVE_DELAY)
    await settle()
    expect(updates).toEqual([])

    row(1).click()
    typed('Firs')
    vi.advanceTimersByTime(AUTOSAVE_DELAY - 1)
    typed('First one')
    vi.advanceTimersByTime(AUTOSAVE_DELAY - 1)
    await settle()
    expect(updates).toEqual([])
    expect(savedNotice().hidden).toBe(true)
    vi.advanceTimersByTime(1)
    await settle()
    expect(updates).toEqual([[1, { name: 'First one' }]])
    expect(savedNotice().hidden).toBe(false)
    expect(name.value).toBe('First one')
    vi.advanceTimersByTime(2000)
    expect(savedNotice().hidden).toBe(true)
  })

  it('does not send a blank name, and still sends the other fields', async () => {
    await shown()
    row(1).click()
    nameField().value = '  '
    field<HTMLTextAreaElement>('textarea').value = 'why'
    await change(nameField())
    expect(updates).toEqual([[1, { description: 'why' }]])
  })

  it('keeps the text of a save that failed, says so, and sends it again with the next save', async () => {
    await shown()
    row(1).click()
    const name = nameField()
    name.value = 'Renamed'
    updateFails = true
    await change(name)
    expect(problem().textContent).toContain('database is locked')
    expect(savedNotice().hidden).toBe(true)
    expect(name.value).toBe('Renamed')
    updateFails = false
    await change(name)
    expect(updates).toEqual([
      [1, { name: 'Renamed' }],
      [1, { name: 'Renamed' }],
    ])
    expect(problem().hidden).toBe(true)
  })

  it('takes what another program wrote into the fields the user did not change, and sends only the others', async () => {
    workspaces = [...workspaces, workspace('w2', 'other')]
    await shown()
    row(1).click()
    const name = nameField()
    name.value = 'Mine'
    tasks = [task({ project: 'w2', name: 'Theirs', description: 'new plan' })]
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(name.value).toBe('Mine')
    expect(field<HTMLSelectElement>('select[aria-label="Project"]').value).toBe('w2')
    expect(field<HTMLTextAreaElement>('textarea').value).toBe('new plan')
    await change(name)
    expect(updates).toEqual([[1, { name: 'Mine' }]])
  })

  it('saves what the form holds when another row is opened', async () => {
    tasks = [task(), task({ id: 2, name: 'Second' })]
    await shown()
    const name = nameField()
    row(1).click()
    name.value = 'Renamed'
    row(2).click()
    expect(name.value).toBe('Second')
    await settle()
    expect(updates).toEqual([[1, { name: 'Renamed' }]])
    expect(name.value).toBe('Second')
    expect(savedNotice().hidden).toBe(true)
  })

  it('adds one Unknown project option however often the task is opened, and New Task takes it away', async () => {
    tasks = [task({ project: 'gone' })]
    await shown()
    const options = (): string[] => [...field<HTMLSelectElement>('select[aria-label="Project"]').options].map((option) => option.value)
    row(1).click()
    row(1).click()
    expect(options()).toEqual(['w1', 'gone'])
    field<HTMLButtonElement>('.tasks-page__header button').click()
    expect(options()).toEqual(['w1'])
    expect(field<HTMLSelectElement>('select[aria-label="Project"]').value).toBe('w1')
    expect(field('.tasks-detail__heading').textContent).toBe('New task')
    expect(row(1).getAttribute('aria-current')).toBe('false')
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
    expect(field<HTMLButtonElement>('button[type="submit"]').hidden).toBe(false)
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
