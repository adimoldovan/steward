import { describe, expect, it } from 'vitest'
import {
  display,
  parse,
  parsedShortcut,
  parseShortcut,
  shortcutDisplays,
} from '../../../src/shared/commandShortcut.ts'
import type { WorkspaceCommand } from '../../../src/shared/workspace.ts'

describe('parse / parseShortcut', () => {
  // Read back through `display`, whose own test pins the ⌃⌥⇧⌘ order.
  it.each([
    ['cmd+d', '⌘D'],
    ['ctrl+opt+shift+cmd+b', '⌃⌥⇧⌘B'],
    ['command+d', '⌘D'],
    ['cmd+option+b', '⌥⌘B'],
    ['cmd+alt+b', '⌥⌘B'],
    ['cmd+control+b', '⌃⌘B'],
    ['⌘+⇧+b', '⇧⌘B'],
    ['CMD+SHIFT+B', '⇧⌘B'],
    ['  cmd + shift + b  ', '⇧⌘B'],
    ['cmd+4', '⌘4'],
    ['cmd+/', '⌘/'],
    ['cmd+g', '⌘G'],
    // A reserved key escapes its reservation with any extra modifier.
    ['cmd+shift+l', '⇧⌘L'],
    ['cmd+shift+k', '⇧⌘K'],
    ['cmd+opt+c', '⌥⌘C'],
    ['ctrl+cmd+w', '⌃⌘W'],
    ['cmd+[', '⌘['],
    ['cmd+shift+]', '⇧⌘]'],
    ['ctrl+opt+cmd+[', '⌃⌥⌘['],
  ])('parses %j as %s', (raw, shown) => {
    const shortcut = parseShortcut(raw)
    expect(shortcut).not.toBeNull()
    expect(display(shortcut!)).toBe(shown)
  })

  it.each([
    ['b', 'missingCommand'],
    ['shift+b', 'missingCommand'],
    ['ctrl+opt+b', 'missingCommand'],
    ['CMD+L', 'reservedKey'],
    // The Previous / Next Workspace menu combos.
    ['ctrl+cmd+[', 'reservedKey'],
    ['ctrl+cmd+]', 'reservedKey'],
    ...['', '   ', 'cmd', 'cmd+shift', 'cmd+a+b', 'cmd+cmd+b', 'cmd+foo+b', 'cmd+b+'].map((raw) => [raw, 'malformed']),
    // A plain object lookup would resolve these to Object's own members.
    ['cmd+constructor+b', 'malformed'],
    ['cmd+__proto__+b', 'malformed'],
  ])('refuses %j as %s', (raw, reason) => {
    expect(parse(raw)).toEqual({ ok: false, reason })
    expect(parseShortcut(raw)).toBeNull()
  })

  it.each(['a', 'b', 'c', 'f', 'h', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 's', 't', 'v', 'w', 'x', 'z', ',', '0', '-', '1', '2', '3'])(
    'reserves bare ⌘%s for the system or the app',
    (key) => {
      expect(parse(`cmd+${key}`)).toEqual({ ok: false, reason: 'reservedKey' })
    },
  )
})

describe('display', () => {
  it('orders modifiers ⌃⌥⇧⌘', () => {
    expect(display(parseShortcut('cmd+d')!)).toBe('⌘D')
    expect(display(parseShortcut('cmd+shift+b')!)).toBe('⇧⌘B')
    expect(display(parseShortcut('ctrl+opt+shift+cmd+b')!)).toBe('⌃⌥⇧⌘B')
  })
})

describe('parsedShortcut / shortcutDisplays', () => {
  const command = (name: string, shortcut: string | null): WorkspaceCommand => ({
    name,
    command: 'make',
    shortcut,
  })

  it('resolves parsedShortcut on a WorkspaceCommand', () => {
    expect(parsedShortcut(command('build', 'cmd+d'))?.character).toBe('d')
    expect(parsedShortcut(command('build', null))).toBeNull()
    expect(parsedShortcut(command('build', 'nonsense'))).toBeNull()
  })

  it('keeps every shortcut when excluding is nil', () => {
    const commands = [
      command('build', 'cmd+d'),
      command('test', 'cmd+shift+t'),
      command('run', null),
      command('lint', 'nonsense'),
    ]
    expect(shortcutDisplays(commands)).toEqual(new Set(['⌘D', '⇧⌘T']))
    expect(shortcutDisplays(commands, null)).toEqual(new Set(['⌘D', '⇧⌘T']))
  })

  it('excludes the edited command', () => {
    const commands = [command('build', 'cmd+d'), command('test', 'cmd+shift+t')]
    expect(shortcutDisplays(commands, 0)).toEqual(new Set(['⇧⌘T']))
    expect(shortcutDisplays(commands, 1)).toEqual(new Set(['⌘D']))
  })

  it('collapses equivalent shortcuts to one canonical display', () => {
    const commands = [command('a', 'cmd+d'), command('b', 'CMD+D')]
    expect(shortcutDisplays(commands)).toEqual(new Set(['⌘D']))
  })
})
