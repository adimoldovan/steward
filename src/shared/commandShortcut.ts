import type { WorkspaceCommand } from './workspace.ts'

/** Ported from `Steward/Models/CommandShortcut.swift`. */
export interface Modifiers {
  control: boolean
  option: boolean
  shift: boolean
  command: boolean
}

/**
 * `character` is always the lowercased/unshifted key; Shift is carried purely in `modifiers`
 * (`CommandShortcut.swift:26-49`, `testKeyEquivalentUsesLowercasedCharacter`).
 */
export interface CommandShortcut {
  character: string
  modifiers: Modifiers
}

export type ParseFailureReason = 'malformed' | 'missingCommand' | 'reservedKey'

export type ParseResult = { ok: true; value: CommandShortcut } | { ok: false; reason: ParseFailureReason }

// A `Map`, not an object literal: a plain object's lookup walks `Object.prototype`, so
// `MODIFIER_TOKENS['constructor']` would resolve to `Object`'s own constructor instead of
// `undefined` and let `cmd+constructor+b` parse as a valid shortcut with a junk modifier key.
const MODIFIER_TOKENS = new Map<string, keyof Modifiers>([
  ['cmd', 'command'],
  ['command', 'command'],
  ['⌘', 'command'],
  ['shift', 'shift'],
  ['⇧', 'shift'],
  ['opt', 'option'],
  ['option', 'option'],
  ['alt', 'option'],
  ['⌥', 'option'],
  ['ctrl', 'control'],
  ['control', 'control'],
  ['⌃', 'control'],
])

// `CommandShortcut.swift:124-125` — checked only when the modifier set is command and nothing
// else (R33).
const BARE_COMMAND_RESERVED_KEYS = new Set([
  'a', 'b', 'c', 'f', 'h', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 's', 't', 'v', 'w', 'x', 'z', ',', '0', '-', '1', '2', '3',
])

// Previous / Next Workspace (⌃⌘[ / ⌃⌘], survey §4 fact 15) — the menu combos from
// `WorkspaceSidebarNavigation`, compared structurally rather than by `display` (R33).
// src/shared/navigation.ts carries no key data of its own (R33), only a doc comment naming the
// same `⌃⌘[` / `⌃⌘]` combos — change both comments together if these keys ever change.
const RESERVED_COMBOS: readonly CommandShortcut[] = [
  { character: '[', modifiers: { control: true, option: false, shift: false, command: true } },
  { character: ']', modifiers: { control: true, option: false, shift: false, command: true } },
]

function modifiersEqual(a: Modifiers, b: Modifiers): boolean {
  return a.control === b.control && a.option === b.option && a.shift === b.shift && a.command === b.command
}

/** Exported for `commandShortcuts.ts`'s ⌘K/bare-shortcut collision check (R33's same rule). */
export function isBareCommand(modifiers: Modifiers): boolean {
  return modifiers.command && !modifiers.control && !modifiers.option && !modifiers.shift
}

function isReserved(shortcut: CommandShortcut): boolean {
  if (isBareCommand(shortcut.modifiers) && BARE_COMMAND_RESERVED_KEYS.has(shortcut.character)) return true
  return RESERVED_COMBOS.some(
    (combo) => combo.character === shortcut.character && modifiersEqual(combo.modifiers, shortcut.modifiers),
  )
}

/**
 * Port of `CommandShortcut.parse` (`CommandShortcut.swift:79-115`). Never throws: a hand-edited
 * config value can never crash the app (R36).
 */
export function parse(raw: string): ParseResult {
  const tokens = raw.split('+').map((token) => token.trim())
  if (tokens.some((token) => token === '')) return { ok: false, reason: 'malformed' }

  const modifiers: Modifiers = { control: false, option: false, shift: false, command: false }
  let character: string | null = null

  for (const token of tokens) {
    const modifier = MODIFIER_TOKENS.get(token.toLowerCase())
    if (modifier !== undefined) {
      if (modifiers[modifier]) return { ok: false, reason: 'malformed' }
      modifiers[modifier] = true
    } else if ([...token].length === 1) {
      // R34: code points, not UTF-16 units — a deliberate approximation of Swift's grapheme count,
      // checked on the original token. Swift then takes `.first` of the *lowercased* form (F9): a
      // lowercase that expands to more than one code point (`'İ'.toLowerCase()`) must still store
      // only its first code point, not the whole expansion.
      if (character !== null) return { ok: false, reason: 'malformed' }
      const lowered = [...token.toLowerCase()]
      character = lowered[0] ?? token.toLowerCase()
    } else {
      return { ok: false, reason: 'malformed' }
    }
  }

  if (character === null) return { ok: false, reason: 'malformed' }
  if (!modifiers.command) return { ok: false, reason: 'missingCommand' }

  const shortcut: CommandShortcut = { character, modifiers }
  if (isReserved(shortcut)) return { ok: false, reason: 'reservedKey' }
  return { ok: true, value: shortcut }
}

/** Reason-less wrapper, port of `CommandShortcut.init?(parsing:)`. */
export function parseShortcut(raw: string): CommandShortcut | null {
  const result = parse(raw)
  return result.ok ? result.value : null
}

/** Menu-style rendering: ⌃⌥⇧⌘ in that fixed order, then the uppercased key. */
export function display(shortcut: CommandShortcut): string {
  let result = ''
  if (shortcut.modifiers.control) result += '⌃'
  if (shortcut.modifiers.option) result += '⌥'
  if (shortcut.modifiers.shift) result += '⇧'
  if (shortcut.modifiers.command) result += '⌘'
  return result + shortcut.character.toUpperCase()
}

export function parsedShortcut(command: WorkspaceCommand): CommandShortcut | null {
  return command.shortcut === null ? null : parseShortcut(command.shortcut)
}

/**
 * Canonical shortcut displays across `commands`, for the (not-yet-ported) editor's duplicate
 * guard. `excluding` drops that index's own shortcut; an out-of-range index excludes nothing.
 */
export function shortcutDisplays(
  commands: readonly WorkspaceCommand[],
  excluding: number | null = null,
): Set<string> {
  const result = new Set<string>()
  commands.forEach((command, index) => {
    if (index === excluding) return
    const shortcut = parsedShortcut(command)
    if (shortcut !== null) result.add(display(shortcut))
  })
  return result
}
