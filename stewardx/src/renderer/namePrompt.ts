import { h } from './dom.ts'

/** Matches `sidebar.css`'s `.name-prompt` rule, for the same reason `fileTreeMenu.ts` holds its own. */
const PROMPT_WIDTH_PX = 220
const PROMPT_HEIGHT_PX = 34

export interface NamePromptOptions {
  readonly initial: string
  readonly placeholder: string
  /**
   * Re-run on every keystroke. A non-null return shows beneath the field and blocks Return from
   * committing — the inline equivalent of Steward's disabled Create/Rename button
   * (`FileBrowserView.swift:454-456`): an invalid name never reaches `onCommit` at all, rather than
   * committing and surfacing a deferred failure alert.
   */
  readonly validate?: (value: string) => string | null
  /** The raw field text. Trimming and refusing are the caller's, which knows what the name is for. */
  readonly onCommit: (value: string) => void
}

/**
 * A one-field prompt in the same positioned-overlay style as `openContextMenu`: Return commits,
 * Escape and an outside click cancel. The New Workspace sheet is Task 5c's; this is the smallest
 * thing that can take a name.
 */
export function openNamePrompt(event: MouseEvent, options: NamePromptOptions): () => void {
  event.preventDefault()
  const left = Math.max(0, Math.min(event.clientX, window.innerWidth - PROMPT_WIDTH_PX))
  const top = Math.max(0, Math.min(event.clientY, window.innerHeight - PROMPT_HEIGHT_PX))
  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    el.remove()
    document.removeEventListener('mousedown', onOutside, true)
  }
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
      } else if (event.key === 'Escape') {
        close()
      }
    },
  })
  const el = h('div', { class: 'name-prompt', style: `left: ${left}px; top: ${top}px` }, input, errorEl)
  document.body.append(el)
  const onOutside = (mouseEvent: Event): void => {
    if (mouseEvent.target instanceof Node && !el.contains(mouseEvent.target)) close()
  }
  document.addEventListener('mousedown', onOutside, true)
  refreshError()
  input.focus()
  input.select()
  return close
}
