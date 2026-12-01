import { copyToClipboard } from './clipboard.ts'
import { h, onEnterOrSpace, type View } from './dom.ts'
import { openContextMenu } from './fileTreeMenu.ts'
import { SplitterView } from './splitter.ts'
import { DEFAULT_START_COMMANDS, startCommand, type StartCommands } from '../shared/startCommands.ts'
import { TASK_STATUSES, taskWorktreeName, type NewTask, type Task, type TaskChanges, type TaskStatus } from '../shared/tasks.ts'
import { isArchived, rootWorkspaces, type Workspace } from '../shared/workspace.ts'

const STATUS_LABEL: Record<TaskStatus, string> = { todo: 'To do', 'in-progress': 'In progress', done: 'Done' }
const GONE = 'That task is gone. Another program deleted it.'
const NOT_SAVED = 'Not saved. The project must be a workspace, and the task must still be there.'
/** How long the form waits after the last key before it saves. A field that loses focus saves at once. */
export const AUTOSAVE_DELAY = 600
const SAVED_NOTICE_TIME = 2000

function messageOf(error: unknown): string {
  return `The tasks database gave an error: ${error instanceof Error ? error.message : String(error)}`
}

/**
 * The fields of the form that differ from the task as its edit started. Also what keeps an unchanged
 * project out of the update: main refuses one that is no longer a workspace.
 */
export function changedFields(task: Task, fields: NewTask): TaskChanges {
  return {
    ...(fields.project === task.project ? {} : { project: fields.project }),
    ...(fields.name.trim() === task.name ? {} : { name: fields.name }),
    ...(fields.description === task.description ? {} : { description: fields.description }),
  }
}

/** The tasks that pass the workspace filter, in groups by status and each group by id. */
export function groupedTasks(tasks: readonly Task[], workspace: string | null): Array<[TaskStatus, Task[]]> {
  const shown = tasks.filter((task) => workspace === null || task.project === workspace).sort((a, b) => a.id - b.id)
  return TASK_STATUSES.map((status): [TaskStatus, Task[]] => [status, shown.filter((task) => task.status === status)]).filter(
    ([, group]) => group.length > 0,
  )
}

/**
 * The Tasks page: every task in `tasks.db` in a list on the left, and one form on the right. The form
 * holds the task of the selected row and saves by itself; with no row selected it adds a task.
 */
export class TasksPageView implements View {
  readonly el: HTMLElement
  private readonly project = h('select', { class: 'tasks-detail__select', 'aria-label': 'Workspace' })
  private readonly status = h(
    'select',
    { class: 'tasks-detail__select', 'aria-label': 'Status' },
    ...TASK_STATUSES.map((value) => h('option', { value }, STATUS_LABEL[value])),
  )
  private readonly worktree = h('span', { class: 'tasks-detail__value' })
  private readonly name = h('input', { class: 'tasks-detail__name', type: 'text', placeholder: 'Task name', 'aria-label': 'Name' })
  private readonly description = h('textarea', {
    class: 'tasks-detail__description',
    placeholder: 'What done looks like, files to touch, links. Claude gets this with the task.',
    'aria-label': 'Description',
  })
  private readonly heading = h('h2', { class: 'tasks-detail__heading' }, 'New task')
  private readonly saved = h('span', { class: 'tasks-detail__saved', role: 'status', hidden: true }, 'Saved')
  private readonly more = h(
    'button',
    { type: 'button', class: 'tasks-detail__more', 'aria-label': 'More actions', title: 'More actions', hidden: true },
    h('i', { class: 'codicon codicon-kebab-vertical' }),
  )
  private readonly submit = h('button', { type: 'submit', class: 'panel-button panel-button--primary tasks-detail__primary' }, 'Add Task')
  private readonly implement = h(
    'button',
    { type: 'button', class: 'panel-button panel-button--primary tasks-detail__primary', hidden: true },
    h('i', { class: 'codicon codicon-git-branch' }),
    'Implement in New Worktree',
  )
  private readonly sends = h('p', { class: 'tasks-detail__sends', hidden: true })
  private readonly filters = h('div', { class: 'tasks-page__filters', role: 'group', 'aria-label': 'Workspaces', hidden: true })
  private readonly rows = h('div', { class: 'tasks-page__rows', hidden: true })
  private readonly split: SplitterView
  /** Hidden until a read answers: a database that cannot be read is not an empty list. */
  private readonly empty = h('p', { class: 'my-pulls-section__empty', hidden: true }, 'No tasks.')
  /** A database error or a write that was refused. On the page, not in a dialog: a reload on window focus can raise it. */
  private readonly problem = h('p', { class: 'my-pulls__status', role: 'alert', hidden: true })
  private tasks: readonly Task[] = []
  private projects: readonly Workspace[] = []
  /** Every workspace, worktrees too: the form names the worktree its task started. */
  private workspaces: readonly Workspace[] = []
  private commands: StartCommands = DEFAULT_START_COMMANDS
  /** The workspace whose tasks the list shows, or `null` for all of them. */
  private filter: string | null = null
  /**
   * The task in the form, as the database had it at the last read or save. A save sends only the
   * fields the form changed from it, so a field another program wrote meanwhile is not written back.
   */
  private editing: Task | null = null
  /** Saves run one after another, and a read waits for them: a read that overtook a save would put the old text back. */
  private pendingSave: Promise<void> = Promise.resolve()
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private savedTimer: ReturnType<typeof setTimeout> | undefined
  /** The problem on the page came from a read, so the next read that works takes it away. */
  private readFailed = false
  private sequence = 0
  private readonly onFocus = (): void => {
    if (!this.el.hidden) this.show()
  }

  constructor(private readonly onWorktreeRefusal: (message: string) => void = () => undefined) {
    const form = h(
      'form',
      {
        class: 'tasks-detail',
        onSubmit: (event: Event) => {
          event.preventDefault()
          if (this.editing === null) void this.add()
          else this.autosave()
        },
        onInput: () => {
          clearTimeout(this.saveTimer)
          this.saveTimer = setTimeout(() => this.autosave(), AUTOSAVE_DELAY)
        },
        onChange: () => this.autosave(),
      },
      h(
        'div',
        { class: 'tasks-detail__body' },
        h('div', { class: 'tasks-detail__header' }, this.heading, this.saved, h('span', { class: 'tasks-detail__spacer' }), this.more),
        this.name,
        h(
          'div',
          { class: 'tasks-detail__facts' },
          h('span', { class: 'tasks-detail__label tasks-detail__status-row' }, 'Status'),
          h('span', { class: 'tasks-detail__status-row' }, this.status),
          h('span', { class: 'tasks-detail__label' }, 'Workspace'),
          h('span', {}, this.project),
          h('span', { class: 'tasks-detail__label tasks-detail__status-row' }, 'Worktree'),
          h('span', { class: 'tasks-detail__status-row' }, this.worktree),
        ),
        h('div', { class: 'tasks-detail__field' }, h('span', { class: 'tasks-detail__label' }, 'Description'), this.description),
      ),
      h('div', { class: 'tasks-detail__footer' }, this.submit, this.implement, this.sends),
    )
    this.status.addEventListener('change', (event) => {
      // Not the form's change: a status is its own write, not part of the text the form saves.
      event.stopPropagation()
      if (this.editing !== null) void this.setStatus(this.editing.id, this.status.value as TaskStatus)
    })
    this.more.addEventListener('click', () => {
      const task = this.editing
      if (task === null) return
      const box = this.more.getBoundingClientRect()
      const at = new MouseEvent('contextmenu', { clientX: box.left, clientY: box.bottom })
      this.showMenu(at, task, this.projectOf(task))
    })
    this.implement.addEventListener('click', () => {
      const task = this.editing
      if (task !== null) void this.startWork(task, this.projectOf(task), true, true)
    })
    const newTask = h(
      'button',
      {
        type: 'button',
        class: 'panel-button panel-button--primary tasks-page__new',
        onClick: () => {
          this.edit(null)
          this.name.focus()
        },
      },
      h('i', { class: 'codicon codicon-add' }),
      'New Task',
    )
    const list = h('section', { class: 'tasks-page__list', 'aria-label': 'Task list' }, this.problem, this.empty, this.rows)
    this.split = new SplitterView(list, form, 0.5, (ratio) => void window.steward.uiState.setTasksRatio(ratio), {
      axis: 'columns',
      minStart: 280,
      minEnd: 360,
      resetRatio: 0.5,
    })
    void window.steward.uiState
      .tasksRatio()
      .then((ratio) => this.split.setRatio(ratio))
      .catch(() => undefined)
    this.el = h(
      'div',
      { class: 'tasks-page', role: 'region', 'aria-labelledby': 'tasks-page-title', hidden: true },
      h('div', { class: 'tasks-page__header' }, h('h1', { class: 'tasks-page__title', id: 'tasks-page-title' }, 'Tasks'), this.filters, h('span', { class: 'tasks-detail__spacer' }), newTask),
      this.split.el,
    )
    // The `steward` command line tool writes the same database, and nothing announces its writes.
    window.addEventListener('focus', this.onFocus)
  }

  show(): void {
    void this.load()
  }

  /** For a change of the tasks folder: the task in the form belongs to the old database, where the same id is another task. */
  reset(): void {
    this.editing = null
    this.edit(null)
    this.showProblem(null)
    // Its rows go too: a read of the new folder can fail, and their ids would name other tasks there.
    this.tasks = []
    this.filter = null
    this.filters.hidden = true
    this.rows.replaceChildren()
    this.rows.hidden = true
    this.empty.hidden = true
  }

  /** Only the newest read draws or reports: a later one overtakes an earlier one. */
  private async load(): Promise<void> {
    const sequence = ++this.sequence
    const saves = this.pendingSave
    await saves
    if (sequence !== this.sequence) return
    try {
      const [tasks, read, commands] = await Promise.all([
        window.steward.tasks.list(),
        window.steward.workspaces.read(),
        window.steward.uiState.startCommands(),
      ])
      if (sequence !== this.sequence) return
      // A save queued during the read may have landed after it, so its answer may be older than the form.
      if (saves !== this.pendingSave) return await this.load()
      this.tasks = tasks
      this.workspaces = read.ok ? read.workspaces : []
      this.projects = rootWorkspaces(this.workspaces)
      this.commands = commands
      if (this.readFailed) this.showProblem(null)
      this.refreshForm()
      this.render()
    } catch (error) {
      if (sequence !== this.sequence) return
      this.showProblem(messageOf(error))
      this.readFailed = true
    }
  }

  private showProblem(message: string | null): void {
    this.readFailed = false
    this.problem.textContent = message ?? ''
    this.problem.hidden = message === null
  }

  private formFields(): NewTask {
    return { project: this.project.value, name: this.name.value, description: this.description.value }
  }

  /**
   * Brings what another program wrote into the open task's form. A field the user changed keeps their
   * text and waits for its save; a field the database did not change is not touched, so the caret stays.
   */
  private refreshForm(): void {
    const before = this.editing
    if (before === null) return
    const fresh = this.tasks.find((task) => task.id === before.id)
    if (fresh === undefined) {
      // Another program deleted it, so what the form holds has nowhere to go.
      this.editing = null
      this.edit(null)
      return
    }
    const kept = changedFields(before, this.formFields())
    this.editing = {
      ...fresh,
      project: 'project' in kept ? before.project : fresh.project,
      name: 'name' in kept ? before.name : fresh.name,
      description: 'description' in kept ? before.description : fresh.description,
    }
    if (!('project' in kept) && fresh.project !== before.project) this.project.value = fresh.project
    if (!('name' in kept) && fresh.name !== before.name) this.name.value = fresh.name
    if (!('description' in kept) && fresh.description !== before.description) this.description.value = fresh.description
  }

  /** `id` when a workspace has it, else `''`, which the Project menu reads as the first workspace. */
  private knownProject(id: string): string {
    return this.projects.some((workspace) => workspace.id === id) ? id : ''
  }

  private projectOf(task: Task): Workspace | undefined {
    return this.projects.find((workspace) => workspace.id === task.project)
  }

  private render(): void {
    // A redraw replaces the rows, so the row or the checkbox that had focus gets it back.
    const active = document.activeElement
    const focused = active instanceof HTMLElement && this.rows.contains(active) ? active.closest('[data-testid]') : null
    const focusedID = focused?.getAttribute('data-testid') ?? null
    const onCheckbox = active instanceof HTMLInputElement
    // The add form never offers a workspace that is gone. An edit keeps its task's project, gone or not.
    this.setProjects(this.editing === null ? this.knownProject(this.project.value) : this.project.value)
    const used = [...new Set(this.tasks.map((task) => task.project))]
    if (this.filter !== null && !used.includes(this.filter)) this.filter = null
    this.renderFilters(used)
    this.empty.hidden = this.tasks.length > 0
    this.rows.hidden = this.tasks.length === 0
    this.rows.replaceChildren(
      ...groupedTasks(this.tasks, this.filter).map(([status, group]) =>
        h(
          'div',
          { class: `tasks-group tasks-group--${status}`, role: 'group', 'aria-labelledby': `tasks-group-${status}` },
          h(
            'div',
            { class: 'tasks-group__header' },
            h('span', { class: 'tasks-group__dot', 'aria-hidden': 'true' }),
            h('h3', { class: 'tasks-group__title', id: `tasks-group-${status}` }, STATUS_LABEL[status]),
            h('span', { class: 'tasks-group__count' }, String(group.length)),
          ),
          ...group.map((task) => this.row(task)),
        ),
      ),
    )
    if (focusedID !== null) {
      this.rows.querySelector<HTMLElement>(`[data-testid="${focusedID}"]${onCheckbox ? ' input' : ''}`)?.focus()
    }
    this.markSelected()
    this.refreshFacts()
  }

  /** One chip per workspace that has a task, and none while every task is in the same one. */
  private renderFilters(used: readonly string[]): void {
    this.filters.hidden = used.length < 2
    const chip = (id: string | null, label: string): HTMLElement =>
      h(
        'button',
        {
          type: 'button',
          class: 'tasks-page__filter',
          'aria-pressed': String(this.filter === id),
          onClick: () => {
            this.filter = id
            this.render()
          },
        },
        label,
      )
    const named = used.map((id) => [id, this.projects.find((workspace) => workspace.id === id)?.name ?? 'Unknown project'] as const)
    this.filters.replaceChildren(chip(null, 'All workspaces'), ...named.map(([id, name]) => chip(id, name)))
  }

  /** The parts of the form that come from the database, not from what the user types. */
  private refreshFacts(): void {
    const task = this.editing
    const id = task === null ? null : taskWorktreeName(task.id)
    const made = this.workspaces.find((workspace) => workspace.parentID === task?.project && workspace.name === id && !isArchived(workspace))
    this.worktree.textContent = made?.name ?? 'None yet'
    this.worktree.classList.toggle('tasks-detail__value--none', made === undefined)
    if (task === null) return
    if (document.activeElement !== this.status) this.status.value = task.status
    this.implement.disabled = this.projectOf(task) === undefined
    this.sends.replaceChildren('Sends ', h('code', {}, `${startCommand(this.commands, 'issue')} s-${task.id}`), ' to Claude')
  }

  private markSelected(): void {
    const selected = this.editing === null ? null : `task-${this.editing.id}`
    for (const row of this.rows.querySelectorAll('.tasks-row')) {
      const isSelected = row.getAttribute('data-testid') === selected
      row.classList.toggle('tasks-row--selected', isSelected)
      row.setAttribute('aria-current', String(isSelected))
    }
  }

  /**
   * Draws the Project menu and selects `id`. An id that no workspace has gets an option of its own,
   * since a task can outlive its project; `''` selects the first workspace.
   */
  private setProjects(id: string): void {
    this.project.replaceChildren(...this.projects.map((workspace) => h('option', { value: workspace.id }, workspace.name)))
    if (id !== '' && this.knownProject(id) === '') {
      this.project.append(h('option', { value: id }, 'Unknown project'))
    }
    this.project.value = id === '' ? (this.projects[0]?.id ?? '') : id
  }

  private row(task: Task): HTMLElement {
    const project = this.projectOf(task)
    const done = h('input', {
      type: 'checkbox',
      class: 'tasks-row__check',
      checked: task.status === 'done',
      'aria-label': `s-${task.id} done`,
      onClick: (event: Event) => event.stopPropagation(),
      onChange: () => void this.setStatus(task.id, done.checked ? 'done' : 'todo'),
    })
    return h(
      'div',
      {
        class: `tasks-row tasks-row--${task.status}`,
        'data-testid': `task-${task.id}`,
        role: 'button',
        tabindex: 0,
        title: task.description,
        onClick: () => this.edit(task),
        onKeydown: onEnterOrSpace(() => this.edit(task)),
        onContextmenu: (event: Event) => {
          if (event instanceof MouseEvent) this.showMenu(event, task, project)
        },
      },
      done,
      h('span', { class: 'tasks-row__id' }, `s-${task.id}`),
      ' ',
      h('span', { class: 'tasks-row__name' }, task.name),
      h('span', { class: 'tasks-row__workspace' }, project?.name ?? 'Unknown project'),
    )
  }

  private showMenu(event: MouseEvent, task: Task, project: Workspace | undefined): void {
    const noWorktree = project === undefined
    openContextMenu(event, [
      { label: 'Edit', run: () => this.edit(task) },
      { label: 'Copy ID', run: () => copyToClipboard(`s-${task.id}`) },
      'separator',
      { label: 'Open in New Worktree', disabled: noWorktree, run: () => void this.startWork(task, project, false, false) },
      { label: 'Open in New Worktree in Background', disabled: noWorktree, run: () => void this.startWork(task, project, true, false) },
      { label: 'Implement in New Worktree', disabled: noWorktree, run: () => void this.startWork(task, project, true, true) },
      'separator',
      { label: 'Delete Task…', run: () => void this.delete(task) },
    ])
  }

  private async startWork(task: Task, project: Workspace | undefined, background: boolean, start: boolean): Promise<void> {
    if (project === undefined) return
    const worktreeName = taskWorktreeName(task.id)
    try {
      const refusal = await window.steward.worktrees.create(project.id, { kind: 'issue', issue: { worktreeName } }, '', background, start)
      if (refusal !== null) {
        this.onWorktreeRefusal(refusal)
        return
      }
      if (task.status !== 'todo') return
      // A creation that git refused also answers with no refusal, so the worktree itself is the proof.
      const read = await window.steward.workspaces.read()
      const made = read.ok && read.workspaces.some((workspace) => workspace.parentID === project.id && workspace.name === worktreeName && !isArchived(workspace))
      if (made) await this.setStatus(task.id, 'in-progress')
    } catch (error) {
      this.showProblem(messageOf(error))
    }
  }

  private async delete(task: Task): Promise<void> {
    if (!window.confirm(`Delete s-${task.id} “${task.name}”? You cannot undo this.`)) return
    try {
      await window.steward.tasks.delete(task.id)
      if (this.editing?.id === task.id) {
        this.editing = null
        this.edit(null)
      }
    } catch (error) {
      this.showProblem(messageOf(error))
      return
    }
    await this.reload()
  }

  /** After a write that worked: the old problem goes away, and the read shows its own if it fails. */
  private async reload(): Promise<void> {
    this.showProblem(null)
    await this.load()
  }

  /** Puts a task in the form, or empties the form with `null`. What the form held for another task is saved first. */
  private edit(task: Task | null): void {
    if (task !== null && task.id === this.editing?.id) {
      this.name.focus()
      return
    }
    this.autosave()
    this.editing = task
    this.setProjects(task?.project ?? this.knownProject(this.project.value))
    this.name.value = task?.name ?? ''
    this.description.value = task?.description ?? ''
    this.heading.textContent = task === null ? 'New task' : `s-${task.id}`
    this.submit.hidden = task !== null
    for (const el of [this.implement, this.sends, this.more]) el.hidden = task === null
    for (const el of this.el.querySelectorAll<HTMLElement>('.tasks-detail__status-row')) el.hidden = task === null
    this.saved.hidden = true
    this.markSelected()
    this.refreshFacts()
    if (task !== null) this.name.focus()
  }

  /**
   * Saves what the form changed in the open task. The changes are read now, so a form that goes to
   * another task right after does not lose them. A blank name is not sent: a task must have one.
   */
  private autosave(): void {
    clearTimeout(this.saveTimer)
    const before = this.editing
    if (before === null) return
    const form = this.formFields()
    const fields = form.name.trim() === '' ? { ...form, name: before.name } : form
    const changes = changedFields(before, fields)
    if (Object.keys(changes).length === 0) return
    // Before the write answers, so a second save that starts meanwhile sends only what is new.
    this.editing = { ...before, ...changes, name: fields.name.trim() }
    this.pendingSave = this.pendingSave.then(async () => {
      let problem: string | null = null
      try {
        if ((await window.steward.tasks.update(before.id, changes)) === null) problem = NOT_SAVED
      } catch (error) {
        problem = messageOf(error)
      }
      const open = this.editing?.id === before.id
      // The form keeps the text, and the next save sends it again.
      if (problem !== null && open) this.editing = before
      if (problem === null && open) this.showSaved()
      this.showProblem(problem)
      void this.load()
    })
  }

  private showSaved(): void {
    this.saved.hidden = false
    clearTimeout(this.savedTimer)
    this.savedTimer = setTimeout(() => (this.saved.hidden = true), SAVED_NOTICE_TIME)
  }

  /** The form stays as it is when the write fails, so nothing typed is lost. */
  private async add(): Promise<void> {
    const fields = this.formFields()
    if (fields.project === '' || fields.name.trim() === '') return
    if (this.submit.disabled) return
    this.submit.disabled = true
    try {
      if ((await window.steward.tasks.add(fields)) === null) {
        this.showProblem(NOT_SAVED)
        return
      }
      // Not when a row was opened while the save ran: that form is the user's now.
      if (this.editing === null) this.edit(null)
    } catch (error) {
      this.showProblem(messageOf(error))
      return
    } finally {
      this.submit.disabled = false
    }
    await this.reload()
  }

  private async setStatus(id: number, status: TaskStatus): Promise<void> {
    let problem: string | null = null
    try {
      if ((await window.steward.tasks.update(id, { status })) === null) problem = GONE
    } catch (error) {
      problem = messageOf(error)
    }
    this.showProblem(problem)
    // Also after a failure: the menu must go back to the status the task has.
    await this.load()
  }

  dispose(): void {
    window.removeEventListener('focus', this.onFocus)
    this.split.dispose()
    clearTimeout(this.saveTimer)
    clearTimeout(this.savedTimer)
    this.el.remove()
  }
}
