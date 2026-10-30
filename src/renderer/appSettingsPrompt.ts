import { h } from './dom.ts'
import { dragPanelByHeader } from './dragPanel.ts'
import { mountOverlay } from './overlay.ts'
import { DEFAULT_CLAUDE_COMMAND } from '../shared/claudeCommand.ts'
import { DEFAULT_START_COMMANDS } from '../shared/startCommands.ts'

/** The raw field text; trimming, and reading blank as the default, is main's. */
export interface AppSettingsValues {
  readonly claudeCommand: string
  readonly issueCommand: string
  readonly pullRequestCommand: string
}

/**
 * StewardX Settings: the app-wide settings, as opposed to a workspace's own. Return or Done commits,
 * Escape, Cancel and an outside click cancel. It wears the workspace sheet's classes.
 */
export function openAppSettingsPrompt(initial: AppSettingsValues, onCommit: (values: AppSettingsValues) => void): () => void {
  const field = (value: string, placeholder: string, label: string): HTMLInputElement =>
    h('input', {
      class: 'settings-prompt__field',
      type: 'text',
      value,
      placeholder,
      'aria-label': label,
      onKeydown: (event: Event) => {
        if (event instanceof KeyboardEvent && event.key === 'Enter') commit()
      },
    })
  const claudeInput = field(initial.claudeCommand, DEFAULT_CLAUDE_COMMAND, 'Default Claude Command')
  const issueInput = field(initial.issueCommand, DEFAULT_START_COMMANDS.issue, 'Issue Command')
  const pullRequestInput = field(initial.pullRequestCommand, DEFAULT_START_COMMANDS.pullRequest, 'Pull Request Command')
  const commit = (): void => {
    const values = { claudeCommand: claudeInput.value, issueCommand: issueInput.value, pullRequestCommand: pullRequestInput.value }
    close()
    onCommit(values)
  }
  const footer = (text: string): HTMLElement => h('div', { class: 'settings-prompt__checkbox-footer' }, text)

  const headerEl = h('div', { class: 'panel-drag-header' }, h('div', { class: 'panel-drag-header__title' }, 'StewardX Settings'))
  const bodyEl = h(
    'div',
    { class: 'panel-body settings-prompt__body' },
    h('label', { class: 'settings-prompt__label' }, 'Default Claude Command'),
    claudeInput,
    footer('What a workspace with no Claude command of its own runs, e.g. sv claude. Remote workspaces ignore it.'),
    h('label', { class: 'settings-prompt__label' }, 'Issue Command'),
    issueInput,
    footer("Sent to Claude, with the issue's id (g-34, f-113), by an issue's Implement in New Worktree."),
    h('label', { class: 'settings-prompt__label' }, 'Pull Request Command'),
    pullRequestInput,
    footer("Sent to Claude, with the pull request's number, by a pull request's Review in New Worktree."),
  )
  const footerEl = h(
    'div',
    { class: 'panel-footer' },
    h('button', { class: 'panel-button', type: 'button', onClick: () => close() }, 'Cancel'),
    h('button', { class: 'panel-button panel-button--primary', type: 'button', onClick: commit }, 'Done'),
  )
  const panelEl = h(
    'div',
    { class: 'settings-prompt__panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'StewardX Settings' },
    headerEl,
    bodyEl,
    footerEl,
  )
  dragPanelByHeader(panelEl, headerEl)
  const close = mountOverlay(h('div', { class: 'settings-prompt' }, panelEl), { boundary: panelEl })
  claudeInput.focus()
  claudeInput.select()
  return close
}
