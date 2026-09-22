import { h } from './dom.ts'
import { clampToViewport, mountOverlay } from './overlay.ts'

/** Matches `sidebar.css`'s `.name-prompt` rule, for the same reason `fileTreeMenu.ts` holds its own. */
const PROMPT_WIDTH_PX = 220
const PROMPT_HEIGHT_PX = 34

export interface NamePromptOptions {
  readonly initial: string
  readonly placeholder: string
  /** Overrides `.name-prompt`'s own width, which is sized for a worktree name. A command line is
   * read far more often than it is typed, and 220px truncates one. */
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
 * A one-field prompt in the same positioned-overlay style as `openContextMenu`: Return commits,
 * Escape and an outside click cancel. This is the smallest thing that can take a name.
 */
export function openNamePrompt(event: MouseEvent, options: NamePromptOptions): () => void {
  event.preventDefault()
  const { left, top } = clampToViewport(event.clientX, event.clientY, options.width ?? PROMPT_WIDTH_PX, PROMPT_HEIGHT_PX)
  const errorEl = h('div', { class: 'name-prompt__error', hidden: true })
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
  const width = options.width === undefined ? '' : `; width: ${options.width}px`
  const el = h('div', { class: 'name-prompt', style: `left: ${left}px; top: ${top}px${width}` }, input, errorEl)
  const close = mountOverlay(el)
  refreshError()
  input.focus()
  input.select()
  return close
}
