import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  failureMessage,
  isOpenableWebURL,
  itermCommand,
  openInITerm,
  openInVSCode,
  openWebURL,
  vscodeCommand,
  type Spawn,
} from '../../../src/main/externalApps.ts'

describe('vscodeCommand', () => {
  it('runs a login interactive shell, single-quoting the path, in the exact -l -i -c order', () => {
    expect(vscodeCommand('/code/steward', '/bin/zsh')).toEqual({
      file: '/bin/zsh',
      args: ['-l', '-i', '-c', "code '/code/steward'"],
    })
  })

  // MUTATION: dropping the single-quote wrap (`code ${directory}` instead of `code
  // ${singleQuoted(directory)}`) leaves a path with a space as two shell words instead of one.
  it('quotes a path with an embedded space and an apostrophe', () => {
    expect(vscodeCommand("/code/my 'app", '/bin/zsh').args[3]).toBe("code '/code/my '\\''app'")
  })
})

describe('itermCommand', () => {
  // MUTATION: quoting the directory here (matching vscodeCommand's habit) would pass a literal
  // `'...'` to `open`, which takes argv directly and never re-parses it.
  it('passes the bare, unquoted directory to open -a iTerm', () => {
    expect(itermCommand('/code/my app')).toEqual({
      file: '/usr/bin/open',
      args: ['-a', 'iTerm', '/code/my app'],
    })
  })
})

describe('failureMessage', () => {
  it('prefers trimmed stderr over the exit code', () => {
    expect(failureMessage('open VS Code', '  zsh: command not found: code\n', 1)).toBe(
      "Couldn't open VS Code: zsh: command not found: code",
    )
  })

  it('strips the escape sequences a .zshrc writes into stderr', () => {
    const stderr = '\x1b]1337;CurrentDir=/Users/user\x07\x1b[31mzsh: command not found: code\x1b[0m\n'
    expect(failureMessage('open VS Code', stderr, 1)).toBe("Couldn't open VS Code: zsh: command not found: code")
  })

  it('falls back to the exit code for stderr that holds nothing but escapes', () => {
    expect(failureMessage('open VS Code', '\x1b]1337;ShellIntegrationVersion=13\x07', 1)).toBe(
      "Couldn't open VS Code: exit code 1",
    )
  })

  // MUTATION: trimming before the strip leaves the space between the colour codes, so this reports
  // an empty detail instead of falling back to the exit code.
  it('strips before it trims, so whitespace inside escapes still counts as empty', () => {
    expect(failureMessage('open VS Code', '\x1b[31m \x1b[0m\n', 1)).toBe("Couldn't open VS Code: exit code 1")
  })

  // MUTATION: trimming after the empty check (or not trimming at all) leaves this string
  // detected as non-empty and reported verbatim instead of falling back to the exit code.
  it('falls back to the exit code for whitespace-only stderr', () => {
    expect(failureMessage('open iTerm2', '   \n\t', 127)).toBe("Couldn't open iTerm2: exit code 127")
  })

  it('falls back to the exit code for empty stderr', () => {
    expect(failureMessage('open iTerm2', '', 2)).toBe("Couldn't open iTerm2: exit code 2")
  })

  // ExternalApps.swift uses a straight ASCII apostrophe, unlike FileOperations.swift.
  it('uses a straight ASCII apostrophe, not a typographic one', () => {
    expect(failureMessage('open VS Code', '', 1)).toContain("Couldn't")
    expect(failureMessage('open VS Code', '', 1)).not.toContain('Couldn’t')
  })
})

interface FakeChild extends EventEmitter {
  readonly stderr: EventEmitter
  readonly kill: ReturnType<typeof vi.fn>
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  Object.assign(child, { stderr: new EventEmitter(), kill: vi.fn() })
  return child
}

function fakeSpawn(): {
  spawn: Spawn
  child: FakeChild
  calls: Array<{ file: string; args: string[]; options: unknown }>
} {
  const child = fakeChild()
  const calls: Array<{ file: string; args: string[]; options: unknown }> = []
  const spawn = ((file: string, args: readonly string[], options: unknown) => {
    calls.push({ file, args: [...args], options })
    return child as unknown as ReturnType<Spawn>
  }) as Spawn
  return { spawn, child, calls }
}

describe('openInVSCode / openInITerm', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resolves null on a clean exit', async () => {
    const { spawn, child } = fakeSpawn()
    const result = openInVSCode('/code/steward', spawn, '/bin/zsh')
    child.emit('close', 0)
    await expect(result).resolves.toBeNull()
  })

  // `stdio` isn't cosmetic — under `'inherit'` the child's `stderr` would be `null`, so every
  // failure message would silently degrade to the exit-code fallback regardless of what the
  // process actually printed.
  it('spawns with stdin null, stdout discarded, and stderr captured', () => {
    const { spawn, calls, child } = fakeSpawn()
    void openInVSCode('/code/steward', spawn, '/bin/zsh')
    child.emit('close', 0)
    expect(calls[0]?.options).toEqual({ stdio: ['ignore', 'ignore', 'pipe'] })
  })

  it('reports the launcher failure message for a non-zero exit, using captured stderr', async () => {
    const { spawn, child } = fakeSpawn()
    const result = openInITerm('/code/steward', spawn)
    child.stderr.emit('data', Buffer.from("Unable to find application named 'iTerm'"))
    child.emit('close', 1)
    await expect(result).resolves.toBe("Couldn't open iTerm2: Unable to find application named 'iTerm'")
  })

  // MUTATION: resolving `null` regardless of `error.message` (or swallowing the 'error' event)
  // leaves this green even though the process never launched.
  it('reports a launch failure distinctly from a non-zero exit', async () => {
    const { spawn, child } = fakeSpawn()
    const result = openInVSCode('/code/steward', spawn, '/bin/zsh')
    child.emit('error', new Error('spawn ENOENT'))
    await expect(result).resolves.toBe("Couldn't open VS Code: spawn ENOENT")
  })

  // MUTATION: a shorter or longer timeout window, or omitting the SIGTERM kill, leaves this red —
  // either it fires before 20s (and the "resolves null" case above breaks) or never fires (this hangs).
  it('reports a timeout distinctly, and kills the process, after 20 seconds of silence', async () => {
    vi.useFakeTimers()
    const { spawn, child } = fakeSpawn()
    const result = openInVSCode('/code/steward', spawn, '/bin/zsh')
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(result).resolves.toBe("Couldn't open VS Code: it didn't respond within 20 seconds.")
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  })

  // `close` hands a `null` code when the child died on a signal rather than exiting — must
  // never fall back to `exitCode ?? 0`, which would read as "exit code 0" (a false success).
  it('reports a distinct message, not "exit code 0", when the process dies on a signal', async () => {
    const { spawn, child } = fakeSpawn()
    const result = openInVSCode('/code/steward', spawn, '/bin/zsh')
    child.emit('close', null)
    await expect(result).resolves.toBe("Couldn't open VS Code: it exited without a status.")
  })

  it('does not also resolve on a close that arrives after the timeout already settled it', async () => {
    vi.useFakeTimers()
    const { spawn, child } = fakeSpawn()
    const result = openInVSCode('/code/steward', spawn, '/bin/zsh')
    await vi.advanceTimersByTimeAsync(20_000)
    child.emit('close', 0)
    await expect(result).resolves.toBe("Couldn't open VS Code: it didn't respond within 20 seconds.")
  })

  it('uses $SHELL when it is set', async () => {
    const originalShell = process.env.SHELL
    process.env.SHELL = '/bin/fish'
    try {
      const { spawn, calls, child } = fakeSpawn()
      const result = openInVSCode('/code/steward', spawn)
      child.emit('close', 0)
      await result
      expect(calls[0]?.file).toBe('/bin/fish')
    } finally {
      if (originalShell === undefined) delete process.env.SHELL
      else process.env.SHELL = originalShell
    }
  })

  // The previous version of this test only ever set $SHELL, so the `?? '/bin/zsh'` half of
  // the default was never exercised. MUTATION: changing the fallback to `/bin/bash` left the
  // whole suite green until this case was added.
  it('falls back to /bin/zsh when $SHELL is unset', async () => {
    const originalShell = process.env.SHELL
    delete process.env.SHELL
    try {
      const { spawn, calls, child } = fakeSpawn()
      const result = openInVSCode('/code/steward', spawn)
      child.emit('close', 0)
      await result
      expect(calls[0]?.file).toBe('/bin/zsh')
    } finally {
      if (originalShell === undefined) delete process.env.SHELL
      else process.env.SHELL = originalShell
    }
  })
})

describe('isOpenableWebURL', () => {
  it('accepts http and https', () => {
    expect(isOpenableWebURL('http://example.com')).toBe(true)
    expect(isOpenableWebURL('https://example.com')).toBe(true)
  })

  // Does NOT pin the explicit `.toLowerCase()` call in `isOpenableWebURL` — WHATWG `URL`
  // already lowercases `protocol` (`new URL('HTTPS://x').protocol === 'https:'`), so this passes
  // whether or not that call is there. It's kept as a regression guard, not as evidence that the
  // explicit lowercasing in this file does anything.
  it('is not tripped up by an uppercase scheme (the platform lowercases it, not this file)', () => {
    expect(isOpenableWebURL('HTTPS://example.com')).toBe(true)
  })

  // MUTATION: allowlisting by substring (`url.includes('http')`) instead of the parsed scheme
  // would let `javascript:alert(1)//http` or similar through.
  it('rejects file, javascript, and a scheme-less string', () => {
    expect(isOpenableWebURL('file:///etc/passwd')).toBe(false)
    expect(isOpenableWebURL('javascript:alert(1)')).toBe(false)
    expect(isOpenableWebURL('not-a-url')).toBe(false)
  })
})

describe('openWebURL', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('opens an allowed URL', () => {
    const openExternal = vi.fn(() => Promise.resolve())
    openWebURL('https://github.com/a/b', openExternal)
    expect(openExternal).toHaveBeenCalledWith('https://github.com/a/b')
  })

  // MUTATION: calling `openExternal` unconditionally (dropping the `isOpenableWebURL` guard)
  // leaves this red — the whole point of the allowlist is that a rejected URL is never opened.
  it('never calls openExternal for a rejected scheme', () => {
    const openExternal = vi.fn(() => Promise.resolve())
    openWebURL('file:///etc/passwd', openExternal)
    expect(openExternal).not.toHaveBeenCalled()
  })

  // `openExternal` returns a promise that can reject (no registered handler for the URL) —
  // must not be left as an unhandled rejection, the same as `copyToClipboard`'s handling.
  it('logs a warning rather than leaving an openExternal rejection unhandled', async () => {
    const openExternal = vi.fn(() => Promise.reject(new Error('denied')))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    openWebURL('https://github.com/a/b', openExternal)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(warn).toHaveBeenCalled()
  })
})
