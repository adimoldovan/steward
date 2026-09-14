import { h } from './dom.ts'

/** Matches `sidebar.css`'s `.settings-prompt` rule, for the same reason `namePrompt.ts` holds its own. */
const PROMPT_WIDTH_PX = 280
const PROMPT_HEIGHT_PX = 96

export interface SettingsPromptValues {
  readonly claudeCommand: string
  readonly remoteCommand: string
}

export interface SettingsPromptOptions {
  readonly initial: SettingsPromptValues
  /** The raw field text for both fields. Trimming and collapsing blank to null are the caller's,
   * same division of labor as `namePrompt.ts` (survey-settings §6 item 6). */
  readonly onCommit: (values: SettingsPromptValues) => void
}

/**
 * The two settings StewardX honours (P5-R25): the claude command override (`sessions.ts:51`) and
 * the OrbStack remote-command prefix (`sessions.ts:52,75`). Same positioned-overlay style as
 * `openNamePrompt` — Return commits both fields at once, Escape and an outside click cancel — just
 * with two labeled fields instead of one.
 */
export function openSettingsPrompt(event: MouseEvent, options: SettingsPromptOptions): () => void {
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
  const commit = (): void => {
    const values = { claudeCommand: claudeInput.value, remoteCommand: remoteInput.value }
    close()
    options.onCommit(values)
  }
  const onKeydown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent)) return
    if (event.key === 'Enter') commit()
    else if (event.key === 'Escape') close()
  }
  const claudeInput = h('input', {
    class: 'settings-prompt__field settings-prompt__field--claude',
    type: 'text',
    value: options.initial.claudeCommand,
    placeholder: 'claude',
    onKeydown,
  })
  const remoteInput = h('input', {
    class: 'settings-prompt__field settings-prompt__field--remote',
    type: 'text',
    value: options.initial.remoteCommand,
    placeholder: 'e.g. orb -m dev-vm',
    onKeydown,
  })
  const el = h(
    'div',
    { class: 'settings-prompt', style: `left: ${left}px; top: ${top}px` },
    h('label', { class: 'settings-prompt__label' }, 'Claude Command'),
    claudeInput,
    h('label', { class: 'settings-prompt__label' }, 'Remote Command'),
    remoteInput,
  )
  document.body.append(el)
  const onOutside = (mouseEvent: Event): void => {
    if (mouseEvent.target instanceof Node && !el.contains(mouseEvent.target)) close()
  }
  document.addEventListener('mousedown', onOutside, true)
  claudeInput.focus()
  claudeInput.select()
  return close
}
