import { describe, expect, it } from 'vitest'
import {
  display,
  parse,
  parsedShortcut,
  parseShortcut,
  shortcutDisplays,
} from '../../../src/shared/commandShortcut.ts'
import type { WorkspaceCommand } from '../../../src/shared/workspace.ts'

// Previous / Next Workspace menu combo keys (survey §4 fact 15, R33) — `[` and `]`.
const MENU_COMBO_KEYS = ['[', ']']

describe('parse / parseShortcut', () => {
  it('parses command plus a letter', () => {
    const shortcut = parseShortcut('cmd+d')
    expect(shortcut?.character).toBe('d')
    expect(shortcut?.modifiers).toEqual({ control: false, option: false, shift: false, command: true })
  })

  it('parses command shift letter', () => {
    const shortcut = parseShortcut('cmd+shift+b')
    expect(shortcut?.character).toBe('b')
    expect(shortcut?.modifiers).toEqual({ control: false, option: false, shift: true, command: true })
  })

  it('parses all modifiers', () => {
    const shortcut = parseShortcut('ctrl+opt+shift+cmd+b')
    expect(shortcut?.character).toBe('b')
    expect(shortcut?.modifiers).toEqual({ control: true, option: true, shift: true, command: true })
  })

  it('accepts modifier aliases', () => {
    expect(parseShortcut('command+d')?.modifiers).toEqual({
      control: false,
      option: false,
      shift: false,
      command: true,
    })
    expect(parseShortcut('cmd+option+b')?.modifiers).toEqual({
      control: false,
      option: true,
      shift: false,
      command: true,
    })
    expect(parseShortcut('cmd+alt+b')?.modifiers).toEqual({
      control: false,
      option: true,
      shift: false,
      command: true,
    })
    expect(parseShortcut('cmd+control+b')?.modifiers).toEqual({
      control: true,
      option: false,
      shift: false,
      command: true,
    })
  })

  it('accepts mac modifier symbol tokens', () => {
    const shortcut = parseShortcut('⌘+⇧+b')
    expect(shortcut?.character).toBe('b')
    expect(shortcut?.modifiers).toEqual({ control: false, option: false, shift: true, command: true })
  })

  it('is case-insensitive and lowercases the key', () => {
    expect(parseShortcut('CMD+SHIFT+B')?.character).toBe('b')
    expect(parseShortcut('Cmd+D')?.character).toBe('d')
  })

  it('ignores surrounding whitespace', () => {
    const shortcut = parseShortcut('  cmd + shift + b  ')
    expect(shortcut?.character).toBe('b')
    expect(shortcut?.modifiers).toEqual({ control: false, option: false, shift: true, command: true })
  })

  it('accepts digit and punctuation keys', () => {
    expect(parseShortcut('cmd+4')?.character).toBe('4')
    expect(parseShortcut('cmd+/')?.character).toBe('/')
  })

  it('accepts a reserved digit with an extra modifier', () => {
    const shortcut = parseShortcut('cmd+shift+1')
    expect(shortcut?.character).toBe('1')
    expect(shortcut?.modifiers).toEqual({ control: false, option: false, shift: true, command: true })
  })

  it('rejects shortcuts without command', () => {
    expect(parseShortcut('b')).toBeNull()
    expect(parseShortcut('shift+b')).toBeNull()
    expect(parseShortcut('ctrl+b')).toBeNull()
    expect(parseShortcut('opt+b')).toBeNull()
  })

  it('rejects reserved cmd+k', () => {
    expect(parseShortcut('cmd+k')).toBeNull()
    expect(parseShortcut('CMD+K')).toBeNull()
  })

  it('rejects the other bare-command system shortcuts', () => {
    for (const key of ['a', 'b', 'c', 'f', 'h', 'm', 'n', 'o', 'p', 'q', 's', 't', 'v', 'w', 'x', 'z', ',']) {
      expect(parseShortcut(`cmd+${key}`), `cmd+${key} should be reserved`).toBeNull()
    }
  })

  it('rejects reserved cmd+l', () => {
    expect(parse('cmd+l')).toEqual({ ok: false, reason: 'reservedKey' })
    expect(parseShortcut('CMD+L')).toBeNull()
    expect(parseShortcut('cmd+shift+l')?.character).toBe('l')
  })

  it('allows an unreserved bare-command letter', () => {
    expect(parseShortcut('cmd+d')?.character).toBe('d')
    expect(parseShortcut('cmd+g')?.character).toBe('g')
  })

  it('allows reserved keys with extra modifiers', () => {
    expect(parseShortcut('cmd+shift+k')?.modifiers).toEqual({
      control: false,
      option: false,
      shift: true,
      command: true,
    })
    expect(parseShortcut('cmd+opt+c')?.modifiers).toEqual({
      control: false,
      option: true,
      shift: false,
      command: true,
    })
    expect(parseShortcut('ctrl+cmd+w')?.character).toBe('w')
  })

  it('rejects empty and whitespace strings', () => {
    expect(parseShortcut('')).toBeNull()
    expect(parseShortcut('   ')).toBeNull()
  })

  it('rejects missing or multiple keys', () => {
    expect(parseShortcut('cmd')).toBeNull()
    expect(parseShortcut('cmd+shift')).toBeNull()
    expect(parseShortcut('cmd+a+b')).toBeNull()
  })

  it('rejects a repeated modifier', () => {
    expect(parseShortcut('cmd+cmd+b')).toBeNull()
  })

  it('rejects an unknown token', () => {
    expect(parseShortcut('cmd+foo+b')).toBeNull()
    expect(parseShortcut('meta+b')).toBeNull()
    expect(parseShortcut('cmd+esc')).toBeNull()
  })

  it('rejects empty tokens from a stray plus', () => {
    expect(parseShortcut('cmd+b+')).toBeNull()
    expect(parseShortcut('+cmd+b')).toBeNull()
    expect(parseShortcut('cmd++b')).toBeNull()
  })

  it('reports missingCommand', () => {
    expect(parse('b')).toEqual({ ok: false, reason: 'missingCommand' })
    expect(parse('shift+b')).toEqual({ ok: false, reason: 'missingCommand' })
    expect(parse('ctrl+opt+b')).toEqual({ ok: false, reason: 'missingCommand' })
  })

  it('reports reservedKey for every bare-command reserved key', () => {
    const keys = [
      'a', 'b', 'c', 'f', 'h', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 's', 't', 'v', 'w', 'x', 'z', ',', '0', '-', '1', '2', '3',
    ]
    for (const key of keys) {
      expect(parse(`cmd+${key}`), `cmd+${key} should report reservedKey`).toEqual({
        ok: false,
        reason: 'reservedKey',
      })
    }
  })

  it('reports reservedKey for the menu combos', () => {
    for (const key of MENU_COMBO_KEYS) {
      expect(parse(`ctrl+cmd+${key}`), `ctrl+cmd+${key} should report reservedKey`).toEqual({
        ok: false,
        reason: 'reservedKey',
      })
    }
  })

  it('leaves the menu combo keys free with other modifiers', () => {
    for (const key of MENU_COMBO_KEYS) {
      expect(parseShortcut(`cmd+${key}`)).not.toBeNull()
      expect(parseShortcut(`cmd+shift+${key}`)).not.toBeNull()
    }
  })

  // The reservation compares the whole modifier set (F7) — an extra modifier (⌥, here) on a
  // reserved combo's own keys must still escape it, the same as any other reserved key.
  it('leaves a menu combo key free with a third modifier added', () => {
    const shortcut = parseShortcut('ctrl+opt+cmd+[')
    expect(shortcut).not.toBeNull()
    expect(shortcut?.character).toBe('[')
  })

  it('rejects unknown tokens inherited from Object.prototype', () => {
    // A plain object literal's lookup would resolve these to Object's own members instead of
    // `undefined` (F4) — must fail exactly like any other unrecognized token.
    expect(parseShortcut('cmd+constructor+b')).toBeNull()
    expect(parseShortcut('cmd+__proto__+b')).toBeNull()
  })

  it('reports malformed for structural problems', () => {
    for (const raw of [
      '', '   ', 'cmd', 'cmd+shift', 'cmd+a+b', 'cmd+cmd+b', 'cmd+foo+b', 'cmd+b+',
      'cmd+constructor+b', 'cmd+__proto__+b',
    ]) {
      expect(parse(raw), `"${raw}" should report malformed`).toEqual({ ok: false, reason: 'malformed' })
    }
  })

  it('succeeds for a valid combo', () => {
    expect(parse('cmd+shift+s')).toEqual({ ok: true, value: parseShortcut('cmd+shift+s') })
  })
})

describe('display', () => {
  it('orders modifiers ⌃⌥⇧⌘', () => {
    expect(display(parseShortcut('cmd+d')!)).toBe('⌘D')
    expect(display(parseShortcut('cmd+shift+b')!)).toBe('⇧⌘B')
    expect(display(parseShortcut('ctrl+opt+shift+cmd+b')!)).toBe('⌃⌥⇧⌘B')
  })

  it('uppercases the key regardless of input case', () => {
    expect(display(parseShortcut('cmd+D')!)).toBe('⌘D')
  })
})

describe('character normalization', () => {
  it('lowercases the character; shift stays in modifiers', () => {
    expect(parseShortcut('cmd+D')?.character).toBe('d')
    expect(parseShortcut('cmd+shift+g')?.character).toBe('g')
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

  it('excludes nothing for an out-of-range index', () => {
    const commands = [command('build', 'cmd+d')]
    expect(shortcutDisplays(commands, 5)).toEqual(new Set(['⌘D']))
    expect(shortcutDisplays(commands, -1)).toEqual(new Set(['⌘D']))
  })
})
