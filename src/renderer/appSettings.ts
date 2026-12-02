import { h, type View } from './dom.ts'
import { DEFAULT_CLAUDE_COMMAND } from '../shared/claudeCommand.ts'
import { DEFAULT_START_COMMANDS, HANDOVER_OFF } from '../shared/startCommands.ts'

const TASKS_FOLDER_NOTE =
  'Where the tasks database and the steward tool are. Set a shared folder so agents that run as another account can use them; give the folder an inherited ACL for that account first (see the README). Existing tasks do not move.'

/**
 * The home view's Steward Settings section: the app-wide settings, as opposed to a workspace's own.
 * A field saves on `change` — Return, or leaving it. Trimming, and reading blank as the default, is main's.
 */
export class AppSettingsView implements View {
  readonly el: HTMLElement
  private readonly claudeInput: HTMLInputElement
  private readonly issueInput: HTMLInputElement
  private readonly pullRequestInput: HTMLInputElement
  private readonly handoverInput: HTMLInputElement
  private readonly tasksFolderInput: HTMLInputElement
  private readonly tasksFolderNote: HTMLElement
  private loadGeneration = 0
  /** Saves run one after another, and a read waits for them: main's read does not queue behind its
   *  writes, so a read sent just after a blur could return the old file and put it back in the field. */
  private pendingSave: Promise<void> = Promise.resolve()

  /**
   * `onClaudeCommandSaved` runs once the default Claude command is written, so the sidebar can re-read it.
   * `onTasksFolderSaved` runs once the Tasks Folder is, so the Tasks page can drop what it holds of the old one.
   */
  constructor(onClaudeCommandSaved: () => void, onTasksFolderSaved: () => void = () => undefined) {
    const { uiState } = window.steward
    const field = (placeholder: string, label: string, save: () => Promise<void>): HTMLInputElement =>
      h('input', {
        class: 'settings-prompt__field',
        type: 'text',
        placeholder,
        // Until a read works: a blank start command saves as the default, so saving one field from
        // empty inputs would reset the others.
        disabled: true,
        onChange: () => {
          this.pendingSave = this.pendingSave.then(save).catch((error: unknown) => {
            console.warn(`Saving ${label} failed`, error)
          })
        },
      })
    const saveStart = (): Promise<void> =>
      uiState.setStartCommands({
        issue: this.issueInput.value,
        pullRequest: this.pullRequestInput.value,
        handover: this.handoverInput.value,
      })
    this.claudeInput = field(DEFAULT_CLAUDE_COMMAND, 'Default Claude Command', () =>
      uiState.setDefaultClaudeCommand(this.claudeInput.value).then(onClaudeCommandSaved),
    )
    this.issueInput = field(DEFAULT_START_COMMANDS.issue, 'Issue Command', saveStart)
    this.pullRequestInput = field(DEFAULT_START_COMMANDS.pullRequest, 'Pull Request Command', saveStart)
    this.handoverInput = field(DEFAULT_START_COMMANDS.handover, 'Handover Command', saveStart)
    this.tasksFolderInput = field('~/.config/steward', 'Tasks Folder', async () => {
      const refusal = await uiState.setTasksFolder(this.tasksFolderInput.value)
      this.tasksFolderNote.textContent = refusal === null ? TASKS_FOLDER_NOTE : `Steward cannot use this folder: ${refusal}`
      onTasksFolderSaved()
    })
    const help = (text: string): HTMLElement => h('div', { class: 'app-settings__help' }, text)
    const row = (text: string, input: HTMLInputElement, note: HTMLElement): HTMLElement => {
      const id = crypto.randomUUID()
      input.setAttribute('aria-labelledby', id)
      return h('div', { class: 'app-settings__row' }, h('span', { class: 'app-settings__label', id }, text), h('div', { class: 'app-settings__control' }, input, note))
    }
    const group = (title: string): HTMLElement => h('h3', { class: 'app-settings__group' }, title)
    this.tasksFolderNote = help(TASKS_FOLDER_NOTE)
    this.el = h(
      'section',
      { class: 'home-card app-settings', role: 'region', 'aria-label': 'Steward Settings' },
      h(
        'div',
        { class: 'home-card__header' },
        h(
          'div',
          { class: 'home-card__titles' },
          h('h2', { class: 'home-card__title' }, 'Steward Settings'),
          h('p', { class: 'home-card__subtitle' }, 'These apply to every workspace.'),
        ),
      ),
      group('Claude'),
      row(
        'Default Claude Command',
        this.claudeInput,
        help('What a workspace with no Claude command of its own runs, e.g. sv claude. Remote workspaces ignore it.'),
      ),
      group('Sent to Claude'),
      row('Issue Command', this.issueInput, help("Sent to Claude, with the issue's id (g-34, f-113, s-12), by an issue's or a task's Implement in New Worktree.")),
      row('Pull Request Command', this.pullRequestInput, help("Sent to Claude, with the pull request's number, by a pull request's Review in New Worktree.")),
      row(
        'Handover Command',
        this.handoverInput,
        help(`Sent to Claude in a worktree that an agent made and left a handover.md in. Type the word "${HANDOVER_OFF}" to send nothing.`),
      ),
      group('Tasks'),
      row('Tasks Folder', this.tasksFolderInput, this.tasksFolderNote),
    )
  }

  /** Fills the fields from main. A field with focus is left alone, so a re-read never eats typing. */
  async load(): Promise<void> {
    const generation = (this.loadGeneration += 1)
    const saves = this.pendingSave
    await saves
    if (generation !== this.loadGeneration) return
    const { uiState } = window.steward
    const [claudeCommand, start, tasksFolder] = await Promise.all([
      uiState.defaultClaudeCommand(),
      uiState.startCommands(),
      uiState.tasksFolder(),
    ])
    if (generation !== this.loadGeneration) return
    // A save queued during the read may have landed after it, so its answer may be older than the fields.
    if (saves !== this.pendingSave) return this.load()
    for (const [input, value] of [
      [this.claudeInput, claudeCommand],
      [this.issueInput, start.issue],
      [this.pullRequestInput, start.pullRequest],
      [this.handoverInput, start.handover],
      [this.tasksFolderInput, tasksFolder],
    ] as const) {
      if (document.activeElement !== input) input.value = value
      input.disabled = false
    }
  }

  focus(): void {
    this.claudeInput.focus()
    this.claudeInput.select()
  }

  dispose(): void {
    this.el.remove()
  }
}
