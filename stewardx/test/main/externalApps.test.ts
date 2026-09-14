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
} from '../../src/main/externalApps.ts'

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

  // MUTATION: trimming after the empty check (or not trimming at all) leaves this string
  // detected as non-empty and reported verbatim instead of falling back to the exit code.
  it('falls back to the exit code for whitespace-only stderr', () => {
    expect(failureMessage('open iTerm2', '   \n\t', 127)).toBe("Couldn't open iTerm2: exit code 127")
  })

  it('falls back to the exit code for empty stderr', () => {
    expect(failureMessage('open iTerm2', '', 2)).toBe("Couldn't open iTerm2: exit code 2")
  })

  // Ruling P5-R73: ExternalApps.swift uses a straight ASCII apostrophe, unlike FileOperations.swift.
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

function fakeSpawn(): { spawn: Spawn; child: FakeChild; calls: Array<{ file: string; args: string[] }> } {
  const child = fakeChild()
  const calls: Array<{ file: string; args: string[] }> = []
  const spawn = ((file: string, args: readonly string[]) => {
    calls.push({ file, args: [...args] })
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

  it('does not also resolve on a close that arrives after the timeout already settled it', async () => {
    vi.useFakeTimers()
    const { spawn, child } = fakeSpawn()
    const result = openInVSCode('/code/steward', spawn, '/bin/zsh')
    await vi.advanceTimersByTimeAsync(20_000)
    child.emit('close', 0)
    await expect(result).resolves.toBe("Couldn't open VS Code: it didn't respond within 20 seconds.")
  })

  it('defaults the shell from $SHELL, falling back to /bin/zsh', async () => {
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
})

describe('isOpenableWebURL', () => {
  it('accepts http and https, case-insensitively', () => {
    expect(isOpenableWebURL('http://example.com')).toBe(true)
    expect(isOpenableWebURL('https://example.com')).toBe(true)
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
})
