import { h } from './dom.ts'
import { displayName } from '../shared/filePath.ts'

/** `kind` is the role, not the colour: `cancel` is also what Escape maps to (survey-viewer §8). */
export interface AlertButton {
  readonly label: string
  readonly kind?: 'destructive' | 'cancel'
  readonly run: () => void
}

export interface AlertSpec {
  readonly title: string
  readonly message: string
  readonly buttons: readonly AlertButton[]
}

/**
 * StewardX's own case: a write the containment boundary refused. Steward has no counterpart, because
 * the boundary is ours, so the wording is ours too.
 */
export const DENIED_REASON = 'The file is outside this workspace’s folder.'

/**
 * ⌘S and a dirty close both land here (survey-viewer §7), and both offer the same two arms the
 * document store has — so they share one spec rather than two that must be kept in step. Steward
 * labels the second arm "Reload from Disk" on the ⌘S path and "Keep Disk Version" on the close
 * path; one call, one label, and the message says the same thing the button does.
 */
export function saveConflictAlert(
  path: string,
  actions: { readonly overwrite: () => void; readonly keepDiskVersion: () => void; readonly cancel: () => void },
  /** Set when the file belongs to a workspace other than the one on screen, as a quit's Save All can ask. */
  workspaceName?: string,
): AlertSpec {
  return {
    title: `“${displayName(path)}”${workspaceName === undefined ? '' : ` in “${workspaceName}”`} changed on disk`,
    message:
      'Its contents changed since you started editing. Overwriting replaces those changes with your version; keeping the disk version discards your edits and loads the version on disk.',
    buttons: [
      { label: 'Overwrite', run: actions.overwrite },
      { label: 'Keep Disk Version', kind: 'destructive', run: actions.keepDiskVersion },
      { label: 'Cancel', kind: 'cancel', run: actions.cancel },
    ],
  }
}

/** One alert for every failure, fed by ⌘S and by save-on-close alike, so two cannot race (survey-viewer §7). */
export function saveFailureAlert(path: string, reason: string, acknowledge: () => void): AlertSpec {
  return {
    title: `Couldn’t save “${displayName(path)}”`,
    message: `${reason} Your changes are still here, so you can fix the problem and save again.`,
    buttons: [{ label: 'OK', kind: 'cancel', run: acknowledge }],
  }
}

export function closeConfirmAlert(
  path: string,
  actions: { readonly save: () => void; readonly dontSave: () => void; readonly cancel: () => void },
): AlertSpec {
  return {
    title: `Do you want to save the changes you made to ${displayName(path)}?`,
    message: 'Your changes will be lost if you don’t save them.',
    buttons: [
      { label: 'Save', run: actions.save },
      { label: 'Don’t Save', kind: 'destructive', run: actions.dontSave },
      { label: 'Cancel', kind: 'cancel', run: actions.cancel },
    ],
  }
}

/** The backdrop is the modality: it covers the whole column, tab strip included (see `viewer.css`).
 *  `backdropClass` lets a window-wide alert (the worktree error alert, `sidebar.css`) swap in a
 *  `position: fixed` backdrop instead of this one's `position: absolute`, without forking the
 *  markup below it. */
export function alertElement(spec: AlertSpec, backdropClass = 'viewer-alert-backdrop'): HTMLElement {
  return h(
    'div',
    { class: backdropClass },
    h(
      'div',
      { class: 'viewer-alert', role: 'alertdialog' },
      h('div', { class: 'viewer-alert__title' }, spec.title),
      h('div', { class: 'viewer-alert__message' }, spec.message),
      h(
        'div',
        { class: 'viewer-alert__buttons' },
        ...spec.buttons.map((button) =>
          h(
            'button',
            {
              class: `viewer-alert__button${button.kind === undefined ? '' : ` viewer-alert__button--${button.kind}`}`,
              type: 'button',
              onClick: () => button.run(),
            },
            button.label,
          ),
        ),
      ),
    ),
  )
}
