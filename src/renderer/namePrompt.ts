import { h } from './dom.ts'
import { mountOverlay } from './overlay.ts'

export interface NamePromptOptions {
  readonly initial: string
  readonly placeholder: string
  /** Overrides `.name-prompt__panel`'s own width, which is sized for a worktree name. A command line is
   * read far more often than it is typed, and 320px truncates one. */
  readonly width?: number
  /**
   * Re-run on every keystroke. A non-null return shows beneath the field and blocks Return from
   * committing: an invalid name never reaches `onCommit` at all, rather than committing and
   * surfacing a deferred failure alert.
   */
  readonly validate?: (value: string) => string | null
  /** The raw field text. Trimming and refusing are the caller's, which knows what the name is for. */
  readonly onCommit: (value: string) => void
}

/**
 * A one-field prompt, centred in the window like every other sheet: Return commits, Escape and an
 * outside click cancel. This is the smallest thing that can take a name.
 */
export function openNamePrompt(options: NamePromptOptions): () => void {
  const errorEl = h('div', { class: 'name-prompt__error', role: 'alert', hidden: true })
  const refreshError = (): void => {
    const message = options.validate?.(input.value) ?? null
    errorEl.textContent = message ?? ''
    errorEl.hidden = message === null
  }
  const input = h('input', {
    class: 'name-prompt__field',
    type: 'text',
    value: options.initial,
    placeholder: options.placeholder,
    onInput: refreshError,
    onKeydown: (event: Event) => {
      if (!(event instanceof KeyboardEvent)) return
      if (event.key === 'Enter') {
        if (options.validate?.(input.value) != null) return
        const value = input.value
        close()
        options.onCommit(value)
      }
    },
  })
  const panelEl = h(
    'div',
    {
      class: 'name-prompt__panel',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': options.placeholder,
      style: options.width === undefined ? '' : `width: ${options.width}px`,
    },
    input,
    errorEl,
  )
  const close = mountOverlay(h('div', { class: 'name-prompt' }, panelEl), { boundary: panelEl })
  refreshError()
  input.focus()
  input.select()
  return close
}
