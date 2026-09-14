import { isBareCommand, parsedShortcut, type CommandShortcut } from '../shared/commandShortcut.ts'
import { commandList, type Workspace } from '../shared/workspace.ts'
import { runWorkspaceCommand } from './workspaceCommand.ts'

/**
 * The base character a physical key produces, ignoring Shift — `event.key` does not (Shift+9 is
 * `'('` on a US layout, not `'9'`), and a parsed shortcut's `character` is always the unshifted
 * key (`commandShortcut.ts`). `event.code` names the physical key regardless of modifiers for the
 * two kinds of key `CommandShortcut.parse` actually accepts as a bare token — a letter or a digit
 * (`BARE_COMMAND_RESERVED_KEYS`'s own members are all letters, digits, or `,`) — so those two cases
 * are handled exactly; anything else (punctuation) falls back to `event.key`, which is exact only
 * unshifted.
 */
function characterFor(event: KeyboardEvent): string {
  if (event.code.startsWith('Key')) return event.code.slice(3).toLowerCase()
  if (event.code.startsWith('Digit')) return event.code.slice(5)
  return event.key.toLowerCase()
}

function matches(shortcut: CommandShortcut, event: KeyboardEvent): boolean {
  return (
    characterFor(event) === shortcut.character &&
    event.metaKey === shortcut.modifiers.command &&
    event.ctrlKey === shortcut.modifiers.control &&
    event.altKey === shortcut.modifiers.option &&
    event.shiftKey === shortcut.modifiers.shift
  )
}

/** Whether `event` is exactly ⌘ plus `key` and nothing else — the ⌘K palette toggle's own check
 * (`main.ts`), scoped to the same bare-command modifier set `BARE_COMMAND_RESERVED_KEYS` reserves
 * `k` under (R33), so ⇧⌘K no longer collides with a command bound to it (task 9b defect). */
export function isBareCommandKeydown(event: KeyboardEvent, key: string): boolean {
  return (
    isBareCommand({ command: event.metaKey, control: event.ctrlKey, option: event.altKey, shift: event.shiftKey }) &&
    event.key.toLowerCase() === key
  )
}

/** The three overlays that own the keyboard while they're open (`commandPalette.ts`,
 * `settingsPrompt.ts`, `namePrompt.ts`) — each marks its root element with this class, the same
 * thing their own outside-click handlers already key off (`!el.contains(target)`), so this reuses
 * that existing convention rather than adding a fourth. */
const OVERLAY_SELECTOR = '.command-palette, .settings-prompt, .name-prompt'

function overlayOpen(): boolean {
  return document.querySelector(OVERLAY_SELECTOR) !== null
}

/**
 * Binds every workspace command's keyboard shortcut (task 8's parser) to running it — one
 * `document.addEventListener('keydown', …, true)` for the whole list, capture phase like ⌘K
 * (`main.ts`), not one hidden control per command (P5-R59, Steward has no such need). Only a
 * command whose shortcut parses is bound; two sharing one shortcut resolve first-match-by-position,
 * deterministically (10a's duplicate check keeps that to a hand-edited config only). Returns an
 * unbinder that `main.ts` discards on purpose (task 10b review, F8): it is bound once at init and
 * lives for the app's lifetime, with no per-workspace-switch teardown to get wrong — kept for
 * symmetry with the `disposers` pattern elsewhere, not because anything calls it.
 */
export function bindCommandShortcuts(getWorkspace: () => Workspace | null): () => void {
  const onKeydown = (event: KeyboardEvent): void => {
    if (overlayOpen()) return
    const workspace = getWorkspace()
    if (workspace === null) return
    for (const command of commandList(workspace)) {
      const shortcut = parsedShortcut(command)
      if (shortcut !== null && matches(shortcut, event)) {
        event.preventDefault()
        runWorkspaceCommand(workspace, command)
        return
      }
    }
  }
  document.addEventListener('keydown', onKeydown, true)
  return () => document.removeEventListener('keydown', onKeydown, true)
}
