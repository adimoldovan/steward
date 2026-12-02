import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { markLaunched, seedSpace } from '../../../src/main/claudeSpaces.ts'
import { claudeCommandLine, commandPaneLine, isLocalHandover, SessionManager, shellCommandLine } from '../../../src/main/sessions.ts'
import type { PtyLike, SpawnPty } from '../../../src/main/pty.ts'
import { MODE_RESET } from '../../../src/main/terminalModes.ts'
import { encodeProjectPath } from '../../../src/shared/claudeCommand.ts'
import { commandKey, sessionKey } from '../../../src/shared/session.ts'
import type { TerminalState } from '../../../src/shared/session.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'

const SESSION_ID = '11111111-1111-4111-8111-111111111111'

class FakePty implements PtyLike {
  readonly writes: string[] = []
  readonly binaryWrites: string[] = []
  readonly resizes: Array<{ cols: number; rows: number }> = []
  killed = false
  private data: ((data: string) => void) | null = null
  private exit: ((event: { exitCode: number; signal?: number }) => void) | null = null

  constructor(readonly pid: number) {}

  onData(cb: (data: string) => void): void {
    this.data = cb
  }

  onExit(cb: (event: { exitCode: number; signal?: number }) => void): void {
    this.exit = cb
  }

  write(data: string): void {
    this.writes.push(data)
  }

  writeBinary(data: string): void {
    this.binaryWrites.push(data)
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows })
  }

  kill(): void {
    this.killed = true
  }

  /** Push output as the child would. */
  emit(data: string): void {
    this.data?.(data)
  }

  /** Deliver a natural exit. */
  finish(exitCode = 0, signal?: number): void {
    this.exit?.(signal === undefined ? { exitCode } : { exitCode, signal })
  }
}

interface Spawns {
  readonly calls: Array<{ file: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number }>
  readonly ptys: FakePty[]
  readonly spawn: SpawnPty
}

function spawns(): Spawns {
  const calls: Spawns['calls'] = []
  const ptys: FakePty[] = []
  const spawn: SpawnPty = (file, args, options) => {
    calls.push({ file, args, cwd: options.cwd, env: options.env, cols: options.cols, rows: options.rows })
    const pty = new FakePty(1000 + ptys.length)
    ptys.push(pty)
    return pty
  }
  return { calls, ptys, spawn }
}

let temp: string
let previousConfigDir: string | undefined
let previousHome: string | undefined

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return makeWorkspace({ id: 'a', name: 'steward', path: temp, ...overrides })
}

function transcript(cwd: string, sessionID: string): void {
  const dir = join(temp, 'home', '.claude', 'projects', encodeProjectPath(cwd))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${sessionID}.jsonl`), '', 'utf8')
}

/** The claude pane is spawned first, the shell pane second. */
function claudePty(recorded: Spawns): FakePty {
  const pty = recorded.ptys[0]
  if (pty === undefined) throw new Error('no claude pane was spawned')
  return pty
}

function shellPty(recorded: Spawns): FakePty {
  const pty = recorded.ptys[1]
  if (pty === undefined) throw new Error('no shell pane was spawned')
  return pty
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'steward-sessions-'))
  previousConfigDir = process.env.STEWARD_CONFIG_DIR
  previousHome = process.env.HOME
  process.env.STEWARD_CONFIG_DIR = join(temp, 'config')
  process.env.HOME = join(temp, 'home')
  mkdirSync(join(temp, 'home'), { recursive: true })
})

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.STEWARD_CONFIG_DIR
  else process.env.STEWARD_CONFIG_DIR = previousConfigDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  rmSync(temp, { recursive: true, force: true })
})

describe('spawning', () => {
  it('spawns exactly two panes, and nothing more on a second open', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    expect(recorded.calls).toHaveLength(2)
    manager.open(workspace(), [])
    expect(recorded.calls).toHaveLength(2)
  })

  it('spawns a login shell at the workspace path, at a usable size', () => {
    const recorded = spawns()
    new SessionManager(recorded.spawn, () => {}).open(workspace(), [])
    const call = recorded.calls[0]
    expect(call?.args).toEqual(['-l', '-i'])
    expect(call?.cwd).toBe(temp)
    expect(call?.cols).toBe(120)
    expect(call?.rows).toBe(30)
  })

  it('sets the terminal environment and drops what belongs to the app', () => {
    process.env.ELECTRON_RUN_AS_NODE = '1'
    process.env.NODE_OPTIONS = '--enable-source-maps'
    process.env.STEWARD_HIDE_WINDOW = '1'
    try {
      const recorded = spawns()
      new SessionManager(recorded.spawn, () => {}).open(workspace(), [])
      const env = recorded.calls[0]?.env
      expect(env?.['TERM']).toBe('xterm-256color')
      expect(env?.['COLORTERM']).toBe('truecolor')
      expect(env?.['ELECTRON_RUN_AS_NODE']).toBeUndefined()
      expect(env?.['NODE_OPTIONS']).toBeUndefined()
      expect(env?.['STEWARD_HIDE_WINDOW']).toBeUndefined()
      expect(env?.['STEWARD_CONFIG_DIR']).toBeUndefined()
      expect(env?.['STEWARD_SPACE_ID']).toBeUndefined()
    } finally {
      delete process.env.ELECTRON_RUN_AS_NODE
      delete process.env.NODE_OPTIONS
      delete process.env.STEWARD_HIDE_WINDOW
    }
  })

  // The one variable no other test could see: every runner — Vitest, Playwright,
  // `npm start` — inherits a developer shell's LANG, while a Finder launch inherits none.
  it('pins LANG when the app has none, and keeps the user\'s own when it has one', () => {
    const previous = process.env.LANG
    try {
      delete process.env.LANG
      const cold = spawns()
      new SessionManager(cold.spawn, () => {}).open(workspace(), [])
      expect(cold.calls[0]?.env['LANG']).toBe('en_US.UTF-8')

      process.env.LANG = 'de_DE.UTF-8'
      const warm = spawns()
      new SessionManager(warm.spawn, () => {}).open(workspace(), [])
      expect(warm.calls[0]?.env['LANG']).toBe('de_DE.UTF-8')
    } finally {
      if (previous === undefined) delete process.env.LANG
      else process.env.LANG = previous
    }
  })

  it('does not spawn when the workspace path is not a directory', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace({ path: join(temp, 'gone') }), [])
    expect(recorded.calls).toHaveLength(0)
    expect(manager.state().running).toEqual([])
    expect(manager.attach(sessionKey('a', 'claude')).buffered).toContain('not an existing directory')
  })
})

describe('the auto-run command', () => {
  it('holds the claude command line until the first output, then writes it once', () => {
    const recorded = spawns()
    new SessionManager(recorded.spawn, () => {}).open(workspace(), [])
    const claude = claudePty(recorded)
    expect(claude.writes).toEqual([])
    claude.emit('% ')
    expect(claude.writes).toEqual(['claude\n'])
    claude.emit('more output')
    expect(claude.writes).toEqual(['claude\n'])
  })

  it('never writes to the shell pane of a local workspace', () => {
    const recorded = spawns()
    new SessionManager(recorded.spawn, () => {}).open(workspace(), [])
    const shell = shellPty(recorded)
    shell.emit('% ')
    shell.emit('% ')
    expect(shell.writes).toEqual([])
  })

  it('writes the bare remote prefix to the shell pane of a remote workspace with no bridge path', () => {
    const recorded = spawns()
    new SessionManager(recorded.spawn, () => {}).open(workspace({ remoteCommand: 'orb -m dev-vm' }), [])
    const shell = shellPty(recorded)
    shell.emit('% ')
    expect(shell.writes).toEqual(['orb -m dev-vm\n'])
  })

  it('continues a wrapped command only after a keystroke in a pane that ran it', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const key = sessionKey('a', 'claude')
    manager.open(workspace({ claudeCommand: 'sv claude' }), [])
    // Typed before the line ran: that keystroke went to the login shell, not to Claude.
    manager.typed(key)
    claudePty(recorded).emit('% ')
    expect(claudePty(recorded).writes).toEqual(['sv claude\n'])

    // A pane opened and left without a word is no conversation, wherever the wrapper's store is.
    manager.restart(key)
    recorded.ptys[2]?.emit('% ')
    expect(recorded.ptys[2]?.writes).toEqual(['sv claude\n'])

    manager.typed(sessionKey('a', 'shell'))
    manager.restart(key)
    recorded.ptys[3]?.emit('% ')
    expect(recorded.ptys[3]?.writes).toEqual(['sv claude\n'])

    manager.typed(key)
    manager.restart(key)
    recorded.ptys[4]?.emit('% ')
    expect(recorded.ptys[4]?.writes).toEqual(['sv claude -- --continue\n'])
  })

  it('continues a remote pane after a keystroke in it', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const key = sessionKey('a', 'claude')
    manager.open(workspace({ remoteCommand: 'orb -m dev-vm' }), [])
    claudePty(recorded).emit('% ')
    expect(claudePty(recorded).writes).toEqual(['orb -m dev-vm claude\n'])

    manager.typed(key)
    manager.restart(key)
    recorded.ptys[2]?.emit('% ')
    expect(recorded.ptys[2]?.writes).toEqual(['orb -m dev-vm claude --continue\n'])
  })

  it('marks nothing from a key pressed in a stopped pane, whose ⏎ is the restart', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const key = sessionKey('a', 'claude')
    manager.open(workspace({ claudeCommand: 'sv claude' }), [])
    claudePty(recorded).emit('% ')

    manager.stop('a')
    manager.typed(key)
    manager.restart(key)
    recorded.ptys[2]?.emit('% ')
    expect(recorded.ptys[2]?.writes).toEqual(['sv claude\n'])

    // The positive control: the same keystroke in the live pane does mark.
    manager.typed(key)
    manager.restart(key)
    recorded.ptys[3]?.emit('% ')
    expect(recorded.ptys[3]?.writes).toEqual(['sv claude -- --continue\n'])
  })

  it('re-resolves the command line on a restart', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).emit('% ')
    expect(claudePty(recorded).writes).toEqual(['claude\n'])

    transcript(temp, SESSION_ID)
    manager.restart(sessionKey('a', 'claude'))
    const restarted = recorded.ptys[2]
    restarted?.emit('% ')
    expect(restarted?.writes).toEqual(['claude --continue\n'])
  })
})

describe('command lines', () => {
  const bridge = '/Users/x/OrbStack/dev-vm/home/x/proj'

  it('keeps a claudeCommand override inside the rooted script', () => {
    expect(
      claudeCommandLine(
        workspace({ remoteCommand: 'orb -m dev-vm', claudeCommand: 'claude --model opus', path: bridge }),
        bridge,
        false,
      ),
    ).toBe("orb -m dev-vm sh -c 'cd '\\''/home/x/proj'\\'' && exec claude --model opus'")
  })

  // The cwd holds a transcript here, which is what makes this case worth asserting: a local pane
  // on the same cwd takes `--continue`. Claude's session store for a remote workspace lives in the
  // VM, so the Mac-side transcript says nothing about it; only the launch marker does.
  it('resumes a remote pane on the launch marker, not on a Mac-side transcript', () => {
    transcript(bridge, SESSION_ID)
    const remote = workspace({ remoteCommand: 'orb -m dev-vm', path: bridge })

    expect(claudeCommandLine(remote, bridge, false)).toBe(
      "orb -m dev-vm sh -c 'cd '\\''/home/x/proj'\\'' && exec claude'",
    )
    markLaunched(remote.id)
    expect(claudeCommandLine(remote, bridge, false)).toBe(
      "orb -m dev-vm sh -c 'cd '\\''/home/x/proj'\\'' && exec claude --continue'",
    )
  })

  it('continues a wrapper inside the VM after its separator', () => {
    const remote = workspace({ remoteCommand: 'orb -m dev-vm', claudeCommand: 'sv claude', path: bridge })
    markLaunched(remote.id)

    expect(claudeCommandLine(remote, bridge, false)).toBe(
      "orb -m dev-vm sh -c 'cd '\\''/home/x/proj'\\'' && exec sv claude -- --continue'",
    )
  })

  it('leaves a remote line with its own resume flag, or no claude word, as written', () => {
    for (const claudeCommand of ['claude --resume x', '/usr/bin/claude']) {
      const remote = workspace({ remoteCommand: 'orb -m dev-vm', claudeCommand, path: bridge })
      markLaunched(remote.id)
      expect(claudeCommandLine(remote, bridge, false)).toBe(
        `orb -m dev-vm sh -c 'cd '\\''/home/x/proj'\\'' && exec ${claudeCommand}'`,
      )
    }
  })

  it('resolves the VM login shell inside the VM, not on the Mac', () => {
    expect(shellCommandLine(workspace({ remoteCommand: 'orb -m dev-vm', path: bridge }), bridge)).toBe(
      'orb -m dev-vm sh -c \'cd \'\\\'\'/home/x/proj\'\\\'\' && exec "${SHELL:-/bin/sh}" -l\'',
    )
  })

  it('takes the app-wide default command when the workspace sets none', () => {
    mkdirSync(join(temp, 'config'), { recursive: true })
    writeFileSync(join(temp, 'config', 'claude-command.json'), JSON.stringify('sv claude'), 'utf8')

    // Nothing launched here yet, so there is nothing to continue.
    expect(claudeCommandLine(workspace(), temp, false)).toBe('sv claude')
  })

  it('never pins a wrapped command, whose sandbox cannot read the hook settings', () => {
    // Seeded as worktree creation does, so the sidecar predates the command becoming wrapped —
    // the case where a `hasSpace` that ignored the wrapper would install a hook nothing can read.
    seedSpace('wt1', SESSION_ID)
    const child = workspace({ id: 'wt1', plainWorktree: true, claudeCommand: 'sv claude' })

    // Twice: the second call is the one that would continue, had the first marked a launch. A
    // shared folder gets nothing at all — unpinned, `--continue` there resumes whichever pane in
    // the folder ran last.
    expect(claudeCommandLine(child, temp, false)).toBe('sv claude')
    expect(claudeCommandLine(child, temp, false)).toBe('sv claude')

    expect(existsSync(join(temp, 'config', 'claude-sessions', 'hook-settings.json'))).toBe(false)
  })

  it('gives a wrapped parent that shares its folder nothing either', () => {
    const parent = workspace({ claudeCommand: 'sv claude' })

    expect(claudeCommandLine(parent, temp, true)).toBe('sv claude')
    expect(claudeCommandLine(parent, temp, true)).toBe('sv claude')
  })

  it('keeps a remote workspace on plain claude, whatever the app-wide default names', () => {
    mkdirSync(join(temp, 'config'), { recursive: true })
    writeFileSync(join(temp, 'config', 'claude-command.json'), JSON.stringify('sv claude'), 'utf8')

    // `sv` is a Mac sandbox tool; inside the VM the pane would die on `exec: sv: not found`.
    expect(claudeCommandLine(workspace({ remoteCommand: 'orb -m dev-vm', path: bridge }), bridge, false)).toBe(
      "orb -m dev-vm sh -c 'cd '\\''/home/x/proj'\\'' && exec claude'",
    )
  })

  it('pins a plain worktree to its own session', () => {
    const line = claudeCommandLine(workspace({ id: 'wt1', plainWorktree: true }), temp, false)
    const sidecar = join(temp, 'config', 'claude-sessions', 'wt1', 'live-session')
    const pinned = readFileSync(sidecar, 'utf8')
    const settings = join(temp, 'config', 'claude-sessions', 'hook-settings.json')
    expect(line).toBe(`STEWARD_SPACE_ID='wt1' claude --settings '${settings}' --session-id '${pinned}'`)
  })

  it('resumes a plain worktree once its transcript exists', () => {
    claudeCommandLine(workspace({ id: 'wt1', plainWorktree: true }), temp, false)
    const sidecar = join(temp, 'config', 'claude-sessions', 'wt1', 'live-session')
    const pinned = readFileSync(sidecar, 'utf8')
    transcript(temp, pinned)
    const settings = join(temp, 'config', 'claude-sessions', 'hook-settings.json')
    expect(claudeCommandLine(workspace({ id: 'wt1', plainWorktree: true }), temp, false)).toBe(
      `STEWARD_SPACE_ID='wt1' claude --settings '${settings}' --resume '${pinned}'`,
    )
  })
})

/**
 * A plain worktree rooted at its parent's own folder shares one cwd with it,
 * so the parent has to become a space too. Left alone, its `--continue` means "the most recent
 * session in this cwd" — which, once the worktree has run, is the worktree's.
 */
describe('a non-git parent that shares its folder with a plain worktree', () => {
  const settings = (): string => join(temp, 'config', 'claude-sessions', 'hook-settings.json')
  const sidecar = (id: string): string => join(temp, 'config', 'claude-sessions', id, 'live-session')

  function spawnParent(child: Workspace): Spawns {
    const recorded = spawns()
    const parent = workspace({ id: 'p' })
    new SessionManager(recorded.spawn, () => {}).open(parent, [parent, child])
    claudePty(recorded).emit('% ')
    return recorded
  }

  it('adopts the parent as a space instead of leaving it on --continue', () => {
    const recorded = spawnParent(workspace({ id: 'w', parentID: 'p', plainWorktree: true }))
    const pinned = readFileSync(sidecar('p'), 'utf8')
    expect(claudePty(recorded).writes).toEqual([
      `STEWARD_SPACE_ID='p' claude --settings '${settings()}' --session-id '${pinned}'\n`,
    ])
  })

  it('adopts the conversation --continue resolves to now, so pinning does not abandon it', () => {
    transcript(temp, SESSION_ID)
    const recorded = spawnParent(workspace({ id: 'w', parentID: 'p', plainWorktree: true }))
    expect(readFileSync(sidecar('p'), 'utf8')).toBe(SESSION_ID)
    expect(claudePty(recorded).writes).toEqual([
      `STEWARD_SPACE_ID='p' claude --settings '${settings()}' --resume '${SESSION_ID}'\n`,
    ])
  })

  it('leaves the parent alone when the worktree is rooted at a sub-folder of its own', () => {
    const recorded = spawnParent(
      workspace({ id: 'w', parentID: 'p', plainWorktree: true, path: join(temp, 'sub') }),
    )
    expect(claudePty(recorded).writes).toEqual(['claude\n'])
    expect(existsSync(sidecar('p'))).toBe(false)
  })

  it('leaves the parent alone when the child is a git worktree, which has its own cwd', () => {
    const recorded = spawnParent(workspace({ id: 'w', parentID: 'p', plainWorktree: false }))
    expect(claudePty(recorded).writes).toEqual(['claude\n'])
    expect(existsSync(sidecar('p'))).toBe(false)
  })
})

/**
 * With N warm workspaces there are 2N ptys and two mounted views. Forwarding every pty's output
 * would serialize 2N−2 streams to a renderer that drops them, on the thread servicing the pane the
 * user is typing in.
 */
describe('forwarding output', () => {
  it('forwards only attached keys, and stops again on detach', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const seen: Array<[string, string]> = []
    manager.onData((key, chunk) => seen.push([key, chunk]))
    manager.open(workspace(), [])

    claudePty(recorded).emit('unwatched ')
    expect(seen).toEqual([])

    manager.attach(sessionKey('a', 'claude'))
    claudePty(recorded).emit('watched ')
    shellPty(recorded).emit('other pane ')
    expect(seen).toEqual([[sessionKey('a', 'claude'), 'watched ']])

    manager.detach(sessionKey('a', 'claude'))
    claudePty(recorded).emit('unwatched again')
    expect(seen).toEqual([[sessionKey('a', 'claude'), 'watched ']])

    // Nothing is lost: the buffer took it all, so the next attach replays the whole pane.
    expect(manager.attach(sessionKey('a', 'claude')).buffered).toBe('unwatched watched unwatched again')
  })
})

describe('running', () => {
  it('gains the id on spawn and loses it only when both panes are gone', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    expect(manager.state().running).toEqual(['a'])
    claudePty(recorded).finish()
    expect(manager.state().running).toEqual(['a'])
    shellPty(recorded).finish()
    expect(manager.state().running).toEqual([])
  })

  it('comes back on a restart', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).finish()
    shellPty(recorded).finish()
    manager.restart(sessionKey('a', 'claude'))
    expect(manager.state().running).toEqual(['a'])
  })

  it('ignores a late exit from a pane that was already restarted', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    const original = claudePty(recorded)
    manager.restart(sessionKey('a', 'claude'))
    original.finish()
    expect(original.killed).toBe(true)
    expect(manager.state().running).toEqual(['a'])
    expect(manager.attach(sessionKey('a', 'claude')).alive).toBe(true)
  })
})

describe('Claude status reports', () => {
  const report = (state: string): string => `\u001b]7501;state=${state}:app=claude-code\u0007`

  function opened(): { manager: SessionManager; recorded: Spawns; published: TerminalState[] } {
    const recorded = spawns()
    const published: TerminalState[] = []
    const manager = new SessionManager(recorded.spawn, (state) => published.push(state))
    manager.open(workspace(), [])
    return { manager, recorded, published }
  }

  it('answers the status query, once per query, and only in the claude pane', () => {
    const { recorded } = opened()
    const claude = claudePty(recorded)
    claude.emit('% ')
    claude.writes.length = 0
    claude.emit('\u001b]7501;?\u0007')
    expect(claude.writes).toEqual(['\u001b]7501;?\u0007'])
    shellPty(recorded).emit('\u001b]7501;?\u0007')
    expect(shellPty(recorded).writes).toEqual([])
  })

  it('reports working, blocked and done as three separate states', () => {
    const { manager, recorded } = opened()
    const claude = claudePty(recorded)
    claude.emit(report('working'))
    expect(manager.state()).toEqual({ running: ['a'], attention: [], working: ['a'], done: [], messages: {} })
    claude.emit(report('blocked:kind=question:msg=YWJj'))
    expect(manager.state()).toEqual({ running: ['a'], attention: ['a'], working: [], done: [], messages: { a: 'abc' } })
    claude.emit(report('done'))
    expect(manager.state()).toEqual({ running: ['a'], attention: [], working: [], done: ['a'], messages: {} })
    claude.emit(report('idle'))
    expect(manager.state()).toEqual({ running: ['a'], attention: [], working: [], done: [], messages: {} })
  })

  it('publishes a new message for an unchanged state, and drops it with the mark', () => {
    const { manager, recorded, published } = opened()
    const claude = claudePty(recorded)
    claude.emit(report('working:msg=b25l'))
    claude.emit(report('working:msg=b25l'))
    claude.emit(report('working:msg=dHdv'))
    expect(published.map((state) => state.messages)).toEqual([{}, { a: 'one' }, { a: 'two' }])
    claude.emit(report('idle:msg=dHdv'))
    expect(manager.state().messages).toEqual({})
    claude.emit(report('working'))
    expect(manager.state().messages).toEqual({})
  })

  it('drops the message when the pane stops', () => {
    const { manager, recorded } = opened()
    claudePty(recorded).emit(report('blocked:msg=b25l'))
    expect(manager.state().messages).toEqual({ a: 'one' })
    manager.stop('a')
    expect(manager.state().messages).toEqual({})
  })

  it('does not read a title update or a real bell as attention', () => {
    const { manager, recorded } = opened()
    claudePty(recorded).emit('\u001b]0;✳ Claude Code\u0007')
    claudePty(recorded).emit('\u0007')
    expect(manager.state()).toEqual({ running: ['a'], attention: [], working: [], done: [], messages: {} })
  })

  it('ignores a report from the shell pane', () => {
    const { manager, recorded } = opened()
    shellPty(recorded).emit(report('blocked'))
    expect(manager.state().attention).toEqual([])
  })

  it('reads a report split across two chunks', () => {
    const { manager, recorded } = opened()
    claudePty(recorded).emit('output\u001b]75')
    claudePty(recorded).emit('01;state=blocked:app=claude-code\u0007')
    expect(manager.state().attention).toEqual(['a'])
  })

  it('does not read a background task report as the session state', () => {
    const { manager, recorded } = opened()
    claudePty(recorded).emit(report('blocked'))
    claudePty(recorded).emit(report('working:id=task1'))
    claudePty(recorded).emit('\u001b]7501;state=clear:id=task1\u0007')
    expect(manager.state()).toMatchObject({ attention: ['a'], working: [] })
  })

  it('answers a repeated query at most once a second', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000)
    try {
      const { recorded } = opened()
      const claude = claudePty(recorded)
      claude.emit('% ')
      claude.writes.length = 0
      claude.emit('\u001b]7501;?\u0007')
      claude.emit('\u001b]7501;?\u0007')
      expect(claude.writes).toHaveLength(1)
      now.mockReturnValue(11_000)
      claude.emit('\u001b]7501;?\u0007')
      expect(claude.writes).toHaveLength(2)
    } finally {
      now.mockRestore()
    }
  })

  it('forgets the state when the workspace stops', () => {
    const { manager, recorded } = opened()
    claudePty(recorded).emit(report('blocked'))
    manager.stop('a')
    expect(manager.state().attention).toEqual([])
  })

  it('does not mark done while the workspace is in the foreground', () => {
    const { manager, recorded } = opened()
    manager.setForeground('a')
    claudePty(recorded).emit(report('done'))
    expect(manager.state().done).toEqual([])
  })

  it('clears done on selecting the workspace, and keeps blocked', () => {
    const { manager, recorded } = opened()
    claudePty(recorded).emit(report('done'))
    manager.setForeground('a')
    expect(manager.state().done).toEqual([])
    claudePty(recorded).emit(report('blocked'))
    manager.setForeground('b')
    manager.setForeground('a')
    expect(manager.state().attention).toEqual(['a'])
  })

  it('forgets the state when the pane exits', () => {
    const { manager, recorded } = opened()
    claudePty(recorded).emit(report('blocked'))
    claudePty(recorded).finish()
    expect(manager.state().attention).toEqual([])
  })

  it('ignores a report from a pane that has already exited, but keeps its output', () => {
    const { manager, recorded } = opened()
    claudePty(recorded).finish()
    claudePty(recorded).emit(report('blocked'))
    expect(manager.state().attention).toEqual([])
    expect(manager.attach(sessionKey('a', 'claude')).buffered).toBe(report('blocked'))
  })

  it('publishes once per real change, never for a no-op', () => {
    const { recorded, published } = opened()
    expect(published).toHaveLength(1)
    claudePty(recorded).emit(report('blocked'))
    expect(published).toHaveLength(2)
    claudePty(recorded).emit(report('blocked'))
    expect(published).toHaveLength(2)
    claudePty(recorded).emit(report('working'))
    expect(published).toHaveLength(3)
    expect(published[2]).toEqual({ running: ['a'], attention: [], working: ['a'], done: [], messages: {} })
  })
})

describe('evictWorkspace', () => {
  it('kills both panes and drops the id from running', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])

    manager.evictWorkspace('a')

    expect(recorded.ptys.every((pty) => pty.killed)).toBe(true)
    expect(manager.state().running).toEqual([])
  })

  it('drops the session record entirely, so the next open respawns with a fresh command line', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    expect(recorded.calls).toHaveLength(2)

    manager.evictWorkspace('a')
    manager.open(workspace({ remoteCommand: 'orb -m dev-vm' }), [])

    // Two more spawns, not zero: had the old `Session` (and its cached pre-remote `Workspace`)
    // survived, `open()`'s `this.sessions.has(...)` guard would have made this a no-op.
    expect(recorded.calls).toHaveLength(4)
    const reopenedClaude = recorded.ptys[2]
    reopenedClaude?.emit('% ')
    expect(reopenedClaude?.writes).toEqual(['orb -m dev-vm claude\n'])
  })

  it('resets the modes for a respawn into a view the eviction left attached', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const data: Array<[string, string]> = []
    manager.open(workspace(), [])
    manager.attach(sessionKey('a', 'shell'))
    manager.onData((key, chunk) => data.push([key, chunk]))
    shellPty(recorded).emit('\u001b[?1004hprompt ')
    data.length = 0

    manager.evictWorkspace('a')
    manager.open(workspace(), [])

    // An evicted record takes the generation with it, so the still-mounted xterm — which holds the
    // modes that scrollback set — would otherwise meet a new shell with no reset in between.
    expect(data).toEqual([[sessionKey('a', 'shell'), MODE_RESET]])
  })

  it('publishes the state change, once', () => {
    const recorded = spawns()
    const published: TerminalState[] = []
    const manager = new SessionManager(recorded.spawn, (state) => published.push(state))
    manager.open(workspace(), [])
    expect(published).toHaveLength(1)

    manager.evictWorkspace('a')

    expect(published).toHaveLength(2)
    expect(published[1]).toEqual({ running: [], attention: [], working: [], done: [], messages: {} })
  })
})

describe('attach, write, resize and teardown', () => {
  it('returns the buffered output and the liveness flag, and answers for an unknown key without throwing', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).emit('hello ')
    claudePty(recorded).emit('world')
    expect(manager.attach(sessionKey('a', 'claude'))).toEqual({ buffered: 'hello world', alive: true })
    claudePty(recorded).finish()
    expect(manager.attach(sessionKey('a', 'claude'))).toEqual({ buffered: 'hello world', alive: false })

    expect(manager.attach(sessionKey('nope', 'claude'))).toEqual({ buffered: '', alive: false })
    expect(() => manager.write(sessionKey('nope', 'shell'), 'x')).not.toThrow()
    expect(() => manager.resize(sessionKey('nope', 'shell'), 80, 24)).not.toThrow()
    expect(() => manager.restart(sessionKey('nope', 'shell'))).not.toThrow()
  })

  it('does not write the auto-run line into a pane that has already exited', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).finish()
    claudePty(recorded).emit('% ')
    expect(claudePty(recorded).writes).toEqual([])
    expect(manager.state().running).toEqual(['a'])
  })

  it('still delivers output a pane prints as it dies', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const seen: string[] = []
    manager.onData((_key, chunk) => seen.push(chunk))
    manager.open(workspace(), [])
    manager.attach(sessionKey('a', 'claude'))
    claudePty(recorded).emit('%% ')
    claudePty(recorded).finish(127)
    claudePty(recorded).emit('claude: command not found\r\n')
    expect(seen).toEqual(['%% ', 'claude: command not found\r\n'])
    expect(manager.attach(sessionKey('a', 'claude'))).toEqual({
      buffered: '%% claude: command not found\r\n',
      alive: false,
    })
  })

  it('drops a payload that is not a string and a dimension node-pty would reject', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    const key = sessionKey('a', 'shell')
    manager.write(key, null as unknown as string)
    for (const [cols, rows] of [
      [Number.NaN, Number.NaN],
      [Number.POSITIVE_INFINITY, 24],
      [0, 0],
      [80, -1],
    ]) {
      manager.resize(key, cols as number, rows as number)
    }
    expect(shellPty(recorded).writes).toEqual([])
    expect(shellPty(recorded).resizes).toEqual([])
  })

  it('forwards writes and resizes to the right pane', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    manager.write(sessionKey('a', 'shell'), 'ls\r')
    manager.resize(sessionKey('a', 'shell'), 90, 40)
    expect(shellPty(recorded).writes).toEqual(['ls\r'])
    expect(shellPty(recorded).resizes).toEqual([{ cols: 90, rows: 40 }])
    expect(claudePty(recorded).resizes).toEqual([])
  })

  /**
   * Quit leaves the ptys alone, so `restart` is the only thing in the manager
   * that kills one. The bulk teardown this replaces is what aborted the app on quit — see
   * `quit.test.ts` for the measurement.
   */
  it('kills a pty only for the pane being restarted', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    manager.open(workspace({ id: 'b' }), [])
    manager.restart(sessionKey('a', 'shell'))
    expect(recorded.ptys.filter((pty) => pty.killed)).toHaveLength(1)
  })
})

describe('data and exit listeners', () => {
  it('reports output and exits by session key', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const data: Array<[string, string]> = []
    const exits: Array<[string, number]> = []
    manager.onData((key, chunk) => data.push([key, chunk]))
    manager.onExit((key, code) => exits.push([key, code]))
    manager.open(workspace(), [])
    manager.attach(sessionKey('a', 'claude'))
    claudePty(recorded).emit('hi')
    shellPty(recorded).finish(3)
    expect(data).toEqual([[sessionKey('a', 'claude'), 'hi']])
    expect(exits).toEqual([[sessionKey('a', 'shell'), 3]])
  })

  it('sends a binary payload down the byte-preserving route, not the text one', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    // an X10 mouse report for a click at column 96: the middle byte is above 127
    const report = '\u001b[M \u0080*'
    manager.writeBinary(sessionKey('a', 'claude'), report)
    expect(claudePty(recorded).binaryWrites).toEqual([report])
    expect(claudePty(recorded).writes).toEqual([])
  })

  it('reports a restart that could not spawn as dead, so the pane can offer the key again', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    expect(manager.restart(sessionKey('a', 'claude'))).toBe(true)

    rmSync(temp, { recursive: true, force: true })
    expect(manager.restart(sessionKey('a', 'claude'))).toBe(false)
    expect(manager.restart(sessionKey('nope', 'claude'))).toBe(false)
  })

  it('does not repeat a failure line that is already the last text in the buffer', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const gone = workspace({ path: join(temp, 'gone') })
    manager.open(gone, [])
    manager.open(gone, [])
    manager.restart(sessionKey('a', 'claude'))
    const line = `Workspace path is not an existing directory: ${join(temp, 'gone')}\r\n`
    expect(manager.attach(sessionKey('a', 'claude')).buffered).toBe(line)
    expect(manager.attach(sessionKey('a', 'shell')).buffered).toBe(line)
  })

  it('still sends a repeated failure line to an attached renderer', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const data: string[] = []
    manager.onData((_key, chunk) => data.push(chunk))
    manager.open(workspace({ path: join(temp, 'gone') }), [])
    manager.attach(sessionKey('a', 'claude'))
    manager.restart(sessionKey('a', 'claude'))
    expect(data).toEqual([`Workspace path is not an existing directory: ${join(temp, 'gone')}\r\n`])
  })

  it('reports a spawn failure as pane content, so an attached renderer sees it', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const data: Array<[string, string]> = []
    manager.open(workspace(), [])
    manager.attach(sessionKey('a', 'claude'))
    manager.onData((key, chunk) => data.push([key, chunk]))
    rmSync(temp, { recursive: true, force: true })
    manager.restart(sessionKey('a', 'claude'))
    expect(data).toEqual([[sessionKey('a', 'claude'), `Workspace path is not an existing directory: ${temp}\r\n`]])
    expect(manager.state().running).toEqual(['a'])
  })
})

describe('stop', () => {
  it('kills both panes and keeps the session and its scrollback', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    shellPty(recorded).emit('before the stop')

    manager.stop('a')

    expect(recorded.ptys.every((pty) => pty.killed)).toBe(true)
    expect(manager.state().running).toEqual([])
    expect(manager.isOpen('a')).toBe(true)
    expect(manager.isRunning('a')).toBe(false)
    expect(manager.attach(sessionKey('a', 'shell'))).toEqual({ buffered: 'before the stop', alive: false })
  })

  it('stops the foreground workspace too', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    manager.setForeground('a')
    manager.stop('a')
    expect(manager.state().running).toEqual([])
  })

  it('is a no-op for a workspace with no session', () => {
    const published: TerminalState[] = []
    const manager = new SessionManager(spawns().spawn, (state) => published.push(state))
    expect(() => manager.stop('nope')).not.toThrow()
    expect(published).toEqual([])
  })

  it('reports an exit for each pane it killed, so a pane on screen shows its notice', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const exits: string[] = []
    manager.onExit((key) => exits.push(key))
    manager.open(workspace(), [])
    shellPty(recorded).finish()
    exits.length = 0

    manager.stop('a')

    expect(exits).toEqual([sessionKey('a', 'claude')])
  })

  it('publishes the state change, once', () => {
    const recorded = spawns()
    const published: TerminalState[] = []
    const manager = new SessionManager(recorded.spawn, (state) => published.push(state))
    manager.open(workspace(), [])

    manager.stop('a')
    manager.stop('a')

    expect(published).toEqual([
      { running: ['a'], attention: [], working: [], done: [], messages: {} },
      { running: [], attention: [], working: [], done: [], messages: {} },
    ])
  })

  it('leaves each killed pty for the drain to wait on', async () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    manager.stop('a')

    let drained = false
    const drain = manager.drain(10_000).then(() => (drained = true))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(drained).toBe(false)

    claudePty(recorded).finish()
    shellPty(recorded).finish()
    await drain
    expect(drained).toBe(true)
  })
})

describe('open after a stop', () => {
  it('respawns both panes into the same buffers', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    shellPty(recorded).emit('kept ')
    manager.stop('a')

    manager.open(workspace(), [])

    expect(recorded.calls).toHaveLength(4)
    expect(manager.state().running).toEqual(['a'])
    recorded.ptys[3]?.emit('new')
    expect(manager.attach(sessionKey('a', 'shell'))).toEqual({ buffered: `kept ${MODE_RESET}new`, alive: true })
  })

  it('forwards the reset to a view that is already attached, without counting as activity', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const data: Array<[string, string]> = []
    const busy: string[] = []
    manager.open(workspace(), [])
    manager.attach(sessionKey('a', 'shell'))
    manager.onData((key, chunk) => data.push([key, chunk]))
    manager.onOutput((id) => busy.push(id))
    manager.stop('a')

    manager.open(workspace(), [])

    expect(data).toEqual([[sessionKey('a', 'shell'), MODE_RESET]])
    // A reset the workspace did not produce leaves the idle sweep's activity clock alone. Real
    // output right after it is the positive control: without one, a hook that never fired at all
    // would read the same.
    expect(busy).toEqual([])
    recorded.ptys[3]?.emit('x')
    expect(busy).toEqual(['a'])
  })

  it('turns them off for a pane that exited on its own, not only one a stop killed', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    shellPty(recorded).emit('\u001b[?1004hbye\r\n')
    claudePty(recorded).finish()
    shellPty(recorded).finish()

    manager.open(workspace(), [])

    // The generation the other tests never reach: an exit bumps none, so this respawn is a spawn
    // younger than one a stop killed.
    expect(manager.attach(sessionKey('a', 'shell')).buffered).toBe(`\u001b[?1004hbye\r\n${MODE_RESET}`)
  })

  it('runs the claude command line again in the respawned pane', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace({ claudeCommand: '/bin/cat' }), [])
    manager.stop('a')
    manager.open(workspace({ claudeCommand: '/bin/cat' }), [])
    recorded.ptys[2]?.emit('% ')
    expect(recorded.ptys[2]?.writes).toEqual(['/bin/cat\n'])
  })

  it('ignores a late exit from a pty the stop killed', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const exits: string[] = []
    manager.open(workspace(), [])
    manager.stop('a')
    manager.open(workspace(), [])
    manager.onExit((key) => exits.push(key))

    claudePty(recorded).finish()
    shellPty(recorded).finish()

    expect(exits).toEqual([])
    expect(manager.state().running).toEqual(['a'])
  })

  it('spawns nothing while one pane still runs', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).finish()
    manager.open(workspace(), [])
    expect(recorded.calls).toHaveLength(2)
  })
})

describe('activity hooks', () => {
  it('reports an eviction of an open session, and nothing for an unknown id', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const evicted: string[] = []
    manager.onEvicted((id) => evicted.push(id))
    manager.open(workspace(), [])
    manager.evictWorkspace('a')
    manager.evictWorkspace('nope')
    expect(evicted).toEqual(['a'])
  })

  it('reports a session once when it is created, not when it respawns', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const opened: string[] = []
    manager.onOpened((id) => opened.push(id))
    manager.open(workspace(), [])
    manager.open(workspace(), [])
    manager.stop('a')
    manager.open(workspace(), [])
    expect(opened).toEqual(['a'])
  })

  it('reports output from both panes, attached or not, and never from a killed pty', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const output: string[] = []
    manager.onOutput((id) => output.push(id))
    manager.open(workspace(), [])
    claudePty(recorded).emit('one')
    shellPty(recorded).emit('two')
    manager.stop('a')
    claudePty(recorded).emit('late')
    expect(output).toEqual(['a', 'a'])
  })
})

describe('seeding a prompt', () => {
  const READY = '\u001b[?2004h\u001b[?1000h'
  const pasted = (text: string): string => `\u001b[200~${text}\u001b[201~`

  it('holds a prompt seeded before the session opens until the Claude TUI is up', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.seed('a', 'fix the bug\nand test it\n')
    manager.open(workspace(), [])
    const claude = claudePty(recorded)

    claude.emit('% ')
    claude.emit('\u001b[?2004h')
    expect(claude.writes).toEqual(['claude\n'])

    claude.emit('\u001b[?10')
    claude.emit('02h')
    expect(claude.writes).toEqual(['claude\n', pasted('fix the bug\nand test it')])
    claude.emit(READY)
    expect(claude.writes).toHaveLength(2)
  })

  it('waits for bracketed paste that a program turned off and on again', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    const claude = claudePty(recorded)
    claude.emit(`% ${READY}\u001b[?2004l`)

    manager.seed('a', 'hello')
    expect(claude.writes).toEqual(['claude\n'])
    claude.emit('\u001b[?2004h')
    expect(claude.writes).toEqual(['claude\n', pasted('hello')])
  })

  it('delivers at once into a TUI that is already up, and to the claude pane only', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    shellPty(recorded).emit(READY)
    claudePty(recorded).emit(`% ${READY}`)

    manager.seed('a', 'hello')

    expect(claudePty(recorded).writes).toEqual(['claude\n', pasted('hello')])
    expect(shellPty(recorded).writes).toEqual([])
  })

  it('delivers to the pane a restart spawns, not to the one it killed', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.seed('a', 'hello')
    manager.open(workspace(), [])
    claudePty(recorded).emit('% ')

    manager.restart(sessionKey('a', 'claude'))
    const restarted = recorded.ptys[2]
    restarted?.emit('% ')
    restarted?.emit('\u001b')
    restarted?.emit(READY.slice(1))

    expect(claudePty(recorded).writes).toEqual(['claude\n'])
    expect(restarted?.writes).toEqual(['claude\n', pasted('hello')])
  })

  it('keeps the prompt across an eviction, and drops it when told to forget', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.seed('a', 'hello')
    manager.open(workspace(), [])
    manager.evictWorkspace('a')
    manager.open(workspace(), [])
    recorded.ptys[2]?.emit(`% ${READY}`)
    expect(recorded.ptys[2]?.writes).toEqual(['claude\n', pasted('hello')])

    manager.seed('a', 'again')
    manager.forgetSeed('a')
    manager.evictWorkspace('a')
    manager.open(workspace(), [])
    recorded.ptys[4]?.emit(`% ${READY}`)
    expect(recorded.ptys[4]?.writes).toEqual(['claude\n'])
  })

  it('does not deliver once mouse tracking is off again', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).emit(`% ${READY}\u001b[?1000l`)
    manager.seed('a', 'hello')
    expect(claudePty(recorded).writes).toEqual(['claude\n'])
  })

  it('strips the control characters that could end the paste early', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).emit(`% ${READY}`)
    manager.seed('a', 'one\r\ntwo\u001b[201~\r\tthree\r\n')
    expect(claudePty(recorded).writes).toEqual(['claude\n', pasted('one\ntwo[201~\n\tthree')])
  })

  it('presses Enter after the paste when asked to submit', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).emit(`% ${READY}`)
    manager.seed('a', '/help', true)
    expect(claudePty(recorded).writes).toEqual(['claude\n', `${pasted('/help')}\r`])
  })

  /** Lets the handover's git check settle; the fake answers at once. */
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

  it.each([
    ['/pickup', ['claude\n', `${pasted('/pickup')}\r`]],
    [null, ['claude\n']],
  ])('sends a handover the Handover Command %j, and nothing when it is off', async (command, writes) => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {}, () => Promise.resolve(true), () => Promise.resolve(command))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace(), [])
    await settle()
    claudePty(recorded).emit(`% ${READY}`)
    expect(claudePty(recorded).writes).toEqual(writes)
  })

  it('submits /handover-pickup once in an adopted worktree holding a handover.md, and never in one it did not adopt', async () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {}, () => Promise.resolve(true))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.open(workspace(), [])
    await settle()
    claudePty(recorded).emit(`% ${READY}`)
    expect(claudePty(recorded).writes).toEqual(['claude\n'])

    manager.expectHandover(realpathSync(temp))
    manager.evictWorkspace('a')
    manager.open(workspace(), [])
    await settle()
    recorded.ptys[2]?.emit(`% ${READY}`)
    expect(recorded.ptys[2]?.writes).toEqual(['claude\n', `${pasted('/handover-pickup')}\r`])

    manager.evictWorkspace('a')
    manager.open(workspace(), [])
    await settle()
    recorded.ptys[4]?.emit(`% ${READY}`)
    expect(recorded.ptys[4]?.writes).toEqual(['claude\n'])
  })

  it('refuses a handover.md that git tracks, since it came with the branch', async () => {
    const recorded = spawns()
    const asked: string[] = []
    const manager = new SessionManager(recorded.spawn, () => {}, (cwd) => (asked.push(cwd), Promise.resolve(false)))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace(), [])
    await settle()
    claudePty(recorded).emit(`% ${READY}`)

    expect(asked).toEqual([temp])
    expect(claudePty(recorded).writes).toEqual(['claude\n'])
  })

  it.each([
    { forgotten: true, writes: ['claude\n'] },
    { forgotten: false, writes: ['claude\n', `${pasted('/handover-pickup')}\r`] },
  ])('delivers a handover unless the workspace was forgotten while its check ran (forgotten: $forgotten)', async ({ forgotten, writes }) => {
    const recorded = spawns()
    let answer: (untracked: boolean) => void = () => {}
    const manager = new SessionManager(recorded.spawn, () => {}, () => new Promise((resolve) => (answer = resolve)))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace(), [])
    if (forgotten) manager.forgetSeed('a')
    answer(true)
    await settle()
    manager.evictWorkspace('a')
    manager.open(workspace(), [])
    await settle()
    recorded.ptys[2]?.emit(`% ${READY}`)
    expect(recorded.ptys[2]?.writes).toEqual(writes)
  })

  it.each([
    { typed: true, writes: ['claude\n'] },
    { typed: false, writes: ['claude\n', `${pasted('/handover-pickup')}\r`] },
  ])('calls off a pickup whose check returns after the reader typed into the pane (typed: $typed)', async ({ typed, writes }) => {
    const recorded = spawns()
    let answer: (untracked: boolean) => void = () => {}
    const manager = new SessionManager(recorded.spawn, () => {}, () => new Promise((resolve) => (answer = resolve)))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace(), [])
    claudePty(recorded).emit(`% ${READY}`)
    manager.typed(sessionKey('a', 'shell'))
    if (typed) manager.typed(sessionKey('a', 'claude'))
    answer(true)
    await settle()
    expect(claudePty(recorded).writes).toEqual(writes)
  })

  it.each([
    { typed: true, writes: ['claude\n'] },
    { typed: false, writes: ['claude\n', `${pasted('/pickup')}\r`] },
  ])('calls off a pickup whose command read returns after the reader typed into the pane (typed: $typed)', async ({ typed, writes }) => {
    const recorded = spawns()
    let answer: (command: string | null) => void = () => {}
    const manager = new SessionManager(recorded.spawn, () => {}, () => Promise.resolve(true), () => new Promise((resolve) => (answer = resolve)))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace(), [])
    claudePty(recorded).emit(`% ${READY}`)
    await settle()
    if (typed) manager.typed(sessionKey('a', 'claude'))
    answer('/pickup')
    await settle()
    expect(claudePty(recorded).writes).toEqual(writes)
  })

  // The Enter that accepts Claude's folder trust dialog, which comes up before the main screen.
  it('keeps a pickup already waiting for the TUI through a key typed before it is up', async () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {}, () => Promise.resolve(true))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace(), [])
    await settle()
    claudePty(recorded).emit('% \u001b[?2004h')
    manager.typed(sessionKey('a', 'claude'), '\r')
    claudePty(recorded).emit(READY)
    expect(claudePty(recorded).writes).toEqual(['claude\n', `${pasted('/handover-pickup')}\r`])
  })

  it.each(['\u001b[B', '\u001bOA', '1'])('keeps a submitted seed through the trust-dialog key %j', (data) => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).emit('% \u001b[?2004h')
    manager.seed('a', '/implement g-1', true)
    manager.typed(sessionKey('a', 'claude'), data)
    claudePty(recorded).emit(READY)
    expect(claudePty(recorded).writes).toEqual(['claude\n', `${pasted('/implement g-1')}\r`])
  })

  it('keeps a running handover check through the Enter that answers the trust dialog', async () => {
    const recorded = spawns()
    let answer: (untracked: boolean) => void = () => {}
    const manager = new SessionManager(recorded.spawn, () => {}, () => new Promise((resolve) => (answer = resolve)))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace(), [])
    claudePty(recorded).emit('% \u001b[?2004h')
    manager.typed(sessionKey('a', 'claude'), '\r')
    answer(true)
    await settle()
    claudePty(recorded).emit(READY)
    expect(claudePty(recorded).writes).toEqual(['claude\n', `${pasted('/handover-pickup')}\r`])
  })

  it('calls off a submitted seed on any other key typed before the TUI is up', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).emit('% \u001b[?2004h')
    manager.seed('a', '/implement g-1', true)
    manager.typed(sessionKey('a', 'claude'), 'c')
    claudePty(recorded).emit(READY)
    expect(claudePty(recorded).writes).toEqual(['claude\n'])
  })

  it('pastes a submitted seed it must keep, unsubmitted, when a key is typed before the TUI is up', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    claudePty(recorded).emit('% \u001b[?2004h')
    manager.seed('a', 'fix the bug', true, 'paste')
    manager.typed(sessionKey('a', 'claude'), 'c')
    claudePty(recorded).emit(READY)
    expect(claudePty(recorded).writes).toEqual(['claude\n', pasted('fix the bug')])
  })

  it('marks a wrapped launch when it submits a seed, so the next launch continues that conversation', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const key = sessionKey('a', 'claude')
    manager.open(workspace({ claudeCommand: 'sv claude' }), [])
    claudePty(recorded).emit(`% ${READY}`)
    manager.seed('a', '/implement g-1', true)
    manager.restart(key)
    recorded.ptys[2]?.emit('% ')
    expect(recorded.ptys[2]?.writes).toEqual(['sv claude -- --continue\n'])
  })

  it('marks a wrapped launch when it submits the handover pickup', async () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {}, () => Promise.resolve(true))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace({ claudeCommand: 'sv claude' }), [])
    await settle()
    claudePty(recorded).emit('% ')
    claudePty(recorded).emit(READY)
    expect(claudePty(recorded).writes).toEqual(['sv claude\n', `${pasted('/handover-pickup')}\r`])
    manager.restart(sessionKey('a', 'claude'))
    recorded.ptys[2]?.emit('% ')
    expect(recorded.ptys[2]?.writes).toEqual(['sv claude -- --continue\n'])
  })

  it('does not mark a wrapped launch for a seed it only pastes', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    const key = sessionKey('a', 'claude')
    manager.open(workspace({ claudeCommand: 'sv claude' }), [])
    claudePty(recorded).emit(`% ${READY}`)
    manager.seed('a', 'draft')
    manager.restart(key)
    recorded.ptys[2]?.emit('% ')
    expect(recorded.ptys[2]?.writes).toEqual(['sv claude\n'])
  })

  it('keeps the pickup through the ⏎ that restarts a dead claude pane', async () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {}, () => Promise.resolve(true))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace(), [])
    await settle()
    claudePty(recorded).finish(1)
    manager.typed(sessionKey('a', 'claude'))
    manager.restart(sessionKey('a', 'claude'))
    recorded.ptys[2]?.emit(`% ${READY}`)
    expect(recorded.ptys[2]?.writes).toEqual(['claude\n', `${pasted('/handover-pickup')}\r`])
  })

  it('still sends a pickup whose check returns before the reader types', async () => {
    const recorded = spawns()
    let answer: (untracked: boolean) => void = () => {}
    const manager = new SessionManager(recorded.spawn, () => {}, () => new Promise((resolve) => (answer = resolve)))
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace(), [])
    claudePty(recorded).emit(`% ${READY}`)
    manager.typed(sessionKey('a', 'shell'))
    answer(true)
    await settle()
    expect(claudePty(recorded).writes).toEqual(['claude\n', `${pasted('/handover-pickup')}\r`])
  })

  it('spends the arm on the first spawn, so a handover.md that turns up later is not acted on', async () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {}, () => Promise.resolve(true))
    manager.expectHandover(realpathSync(temp))
    manager.open(workspace(), [])
    claudePty(recorded).emit(`% ${READY}`)

    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    manager.evictWorkspace('a')
    manager.open(workspace(), [])
    await settle()
    recorded.ptys[2]?.emit(`% ${READY}`)

    expect(claudePty(recorded).writes).toEqual(['claude\n'])
    expect(recorded.ptys[2]?.writes).toEqual(['claude\n'])
  })

  it('ignores a prompt with nothing in it', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.seed('a', ' \n')
    manager.open(workspace(), [])
    claudePty(recorded).emit(`% ${READY}`)
    expect(claudePty(recorded).writes).toEqual(['claude\n'])
  })
})

describe('workspace commands', () => {
  it('cds to the workspace root after the profile, and runs a remote command in a VM login shell', () => {
    expect(commandPaneLine(workspace(), "/Users/me/o'brien", 'make build')).toBe(
      "( cd '/Users/me/o'\\''brien' && make build )",
    )
    // The line as the VM's `sh -c` receives it, once the local shell has taken the outer quotes off.
    const line = commandPaneLine(workspace({ remoteCommand: 'orb -m dev-vm' }), '/Users/me/OrbStack/dev-vm/srv/app', "echo 'hi'")
    const vmScript = execFileSync('/bin/sh', ['-c', line.replace(/^orb -m dev-vm/, "printf '%s\\n'")], { encoding: 'utf8' })
    expect(vmScript).toBe(
      'sh\n-c\n' + String.raw`cd '/srv/app' && exec "${'$'}{SHELL:-/bin/sh}" -lc '( cd '\''/srv/app'\'' && echo '\''hi'\'' )'` + '\n',
    )
  })

  it('runs a command in its own pty as one shell line, and reports how it ended', () => {
    const recorded = spawns()
    const exits: Array<[string, number]> = []
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.onExit((key, code) => exits.push([key, code]))
    manager.open(workspace(), [])

    expect(manager.commandStatuses('a')).toEqual({})
    expect(manager.runCommand('a', 'build', 'make build')).toBe('running')
    expect(recorded.calls[2]?.args).toEqual(['-l', '-i', '-c', `( cd '${temp}' && make build )`])
    expect(manager.commandStatuses('a')).toEqual({ build: 'running' })

    recorded.ptys[2]!.finish(2)

    expect(exits).toEqual([[commandKey('a', 'build'), 2]])
    expect(manager.commandStatuses('a')).toEqual({ build: { exitCode: 2 } })
  })

  // MUTATION: reading only `exitCode` leaves this red — a Ctrl-C would turn the tab green.
  it('reports a command killed by a signal as 128 + the signal', () => {
    const recorded = spawns()
    const exits: Array<[string, number]> = []
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.onExit((key, code) => exits.push([key, code]))
    manager.open(workspace(), [])
    manager.runCommand('a', 'watch', 'make watch')

    recorded.ptys[2]!.finish(0, 2)

    expect(exits).toEqual([[commandKey('a', 'watch'), 130]])
    expect(manager.commandStatuses('a')).toEqual({ watch: { exitCode: 130 } })
  })

  // MUTATION: dropping the `entry.pane.pty === null` test leaves this red — a second click would kill a build half done.
  it('does not start a second run while one runs, and runs the new text next time', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    manager.runCommand('a', 'build', 'make build')

    manager.runCommand('a', 'build', 'make build')
    expect(recorded.calls).toHaveLength(3)
    expect(recorded.ptys[2]!.killed).toBe(false)

    recorded.ptys[2]!.finish(0)
    manager.runCommand('a', 'build', 'make all')
    expect(recorded.calls[3]?.args.at(-1)).toBe(`( cd '${temp}' && make all )`)
  })

  it('counts a running command as a live process', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    manager.runCommand('a', 'build', 'make build')
    recorded.ptys[0]!.finish()
    recorded.ptys[1]!.finish()
    expect(manager.isRunning('a')).toBe(true)

    recorded.ptys[2]!.finish(1)
    expect(manager.isRunning('a')).toBe(false)
  })

  // MUTATION: `open` testing `isRunning` instead of `hasLivePanes` leaves this red.
  it('respawns dead claude and shell panes on open while a command still runs', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    manager.runCommand('a', 'dev', 'npm run dev')
    recorded.ptys[0]!.finish()
    recorded.ptys[1]!.finish()

    manager.open(workspace(), [])

    expect(recorded.calls).toHaveLength(5)
    expect(recorded.ptys[2]!.killed).toBe(false)
  })

  // The text must come from the config through `runCommand`, which a restart cannot read.
  it('does not restart a command pane itself', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    manager.runCommand('a', 'build', 'make build')

    expect(manager.restart(commandKey('a', 'build'))).toBe(false)
    expect(recorded.ptys[2]!.killed).toBe(false)
    expect(recorded.calls).toHaveLength(3)
  })

  it('kills and forgets a command that left the config, and keeps the others', () => {
    const recorded = spawns()
    const exits: Array<[string, number]> = []
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.onExit((key, code) => exits.push([key, code]))
    manager.open(workspace(), [])
    manager.runCommand('a', 'dev', 'npm run dev')
    manager.runCommand('a', 'test', 'npm test')

    manager.pruneCommands([workspace({ commands: [{ name: 'test', command: 'npm test', shortcut: null }] })])

    expect(recorded.ptys[2]!.killed).toBe(true)
    expect(recorded.ptys[3]!.killed).toBe(false)
    expect(exits).toEqual([[commandKey('a', 'dev'), 129]])
    expect(manager.commandStatuses('a')).toEqual({ test: 'running' })
  })

  // MUTATION: reporting 0 for a killed command leaves this red — its tab would turn green.
  it.each(['stop', 'evictWorkspace'] as const)('%s kills a running command and reports it as failed', (method) => {
    const recorded = spawns()
    const exits: Array<[string, number]> = []
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.onExit((key, code) => exits.push([key, code]))
    manager.open(workspace(), [])
    manager.runCommand('a', 'build', 'make build')

    manager[method]('a')

    expect(recorded.ptys[2]!.killed).toBe(true)
    expect(exits).toContainEqual([commandKey('a', 'build'), 129])
  })

  it('runs nothing for a workspace with no open session', () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    expect(manager.runCommand('a', 'build', 'make build')).toBe('idle')
    expect(recorded.calls).toHaveLength(0)
  })
})

describe('isLocalHandover', () => {
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync('/usr/bin/git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'pipe',
    })
  }
  function repo(): string {
    const path = join(temp, 'repo')
    mkdirSync(path)
    git(path, 'init')
    writeFileSync(join(path, 'README.md'), 'x\n')
    git(path, 'add', '.')
    git(path, 'commit', '-m', 'init')
    return path
  }

  it('answers yes for an untracked handover.md, an excluded one included', async () => {
    const path = repo()
    writeFileSync(join(path, 'handover.md'), '# Handover\n')
    expect(await isLocalHandover(path)).toBe(true)
    writeFileSync(join(path, '.git', 'info', 'exclude'), '/handover.md\n')
    expect(await isLocalHandover(path)).toBe(true)
  })

  it('answers no for one the branch carries, in any case, even before the index is written', async () => {
    const path = repo()
    writeFileSync(join(path, 'Handover.md'), '# Not yours\n')
    git(path, 'add', 'Handover.md')
    git(path, 'commit', '-m', 'carry')
    expect(await isLocalHandover(path)).toBe(false)
    rmSync(join(path, '.git', 'index'))
    expect(await isLocalHandover(path)).toBe(false)
  })

  it('answers no for one staged but not committed', async () => {
    const path = repo()
    writeFileSync(join(path, 'Handover.md'), '# Staged\n')
    git(path, 'add', 'Handover.md')
    expect(await isLocalHandover(path)).toBe(false)
  })

  it('answers no outside a repository', async () => {
    writeFileSync(join(temp, 'handover.md'), '# Handover\n')
    expect(await isLocalHandover(temp)).toBe(false)
  })
})

describe('SessionManager.drain', () => {
  it('kills every pty and resolves only once each exit has arrived', async () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    manager.open(workspace({ id: 'b' }), [])
    let drained = false
    const drain = manager.drain().then(() => (drained = true))
    expect(recorded.ptys.map((pty) => pty.killed)).toEqual([true, true, true, true])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(drained).toBe(false)
    for (const pty of recorded.ptys) pty.finish()
    await drain
    expect(manager.state().running).toEqual([])
  })

  it('waits for the exit of a pty killed earlier, whose pane callback the kill suppressed', async () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    manager.open(workspace(), [])
    manager.evictWorkspace('a')
    shellPty(recorded).finish()
    let drained = false
    const drain = manager.drain(1_000).then(() => (drained = true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(drained).toBe(false)
    claudePty(recorded).finish()
    await drain
    expect(drained).toBe(true)
  })

  it('does not wait past its bound for a pty that never exits', async () => {
    vi.useFakeTimers()
    try {
      const recorded = spawns()
      const manager = new SessionManager(recorded.spawn, () => {})
      manager.open(workspace(), [])
      let drained = false
      const drain = manager.drain().then(() => (drained = true))
      await vi.advanceTimersByTimeAsync(2_999)
      expect(drained).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(drained).toBe(true)
      await drain
    } finally {
      vi.useRealTimers()
    }
  })

  it('spawns nothing after a drain, so a late restore cannot leave a live pty behind', async () => {
    const recorded = spawns()
    const manager = new SessionManager(recorded.spawn, () => {})
    await manager.drain()
    manager.open(workspace(), [])
    expect(recorded.ptys).toEqual([])
    expect(manager.state().running).toEqual([])
  })
})
