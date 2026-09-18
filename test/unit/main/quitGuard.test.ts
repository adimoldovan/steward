import type { MessageBoxOptions } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  asDirtyDocuments,
  asSaveResult,
  confirmUnsaved,
  guardGate,
  QuitGuard,
  RendererRequests,
  RENDERER_ANSWER_MS,
  unsavedIn,
  type QuitGuardDeps,
} from '../../../src/main/quitGuard.ts'
import type { DirtyDocument } from '../../../src/shared/unsavedChanges.ts'

function event() {
  return { prevented: 0, preventDefault() { this.prevented += 1 } }
}

/** A guard over fakes, whose `confirm` answers are released by the test. */
function guard(answers: boolean[] = []) {
  const log: string[] = []
  let release: ((ok: boolean) => void) | null = null
  const deps: QuitGuardDeps = {
    confirm: (purpose) => {
      log.push(`confirm:${purpose}`)
      const next = answers.shift()
      if (next !== undefined) return Promise.resolve(next)
      return new Promise((resolve) => (release = resolve))
    },
    suspendSaving: () => log.push('suspendSaving'),
    drain: async () => {
      log.push('drain')
    },
    quit: () => log.push('quit'),
    relaunch: () => log.push('relaunch'),
  }
  return { log, guard: new QuitGuard(deps), answer: (ok: boolean) => release?.(ok) }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('QuitGuard, quit', () => {
  it('holds the quit until the check approves it, then quits again and lets that one through', async () => {
    const g = guard([true])
    const first = event()
    g.guard.onBeforeQuit(first)
    expect(first.prevented).toBe(1)
    await flush()
    expect(g.log).toEqual(['confirm:quit', 'suspendSaving', 'drain', 'quit'])

    const second = event()
    g.guard.onBeforeQuit(second)
    expect(second.prevented).toBe(0)
  })

  it('keeps the app on a refused check, and asks again on the next quit', async () => {
    const g = guard([false, false])
    g.guard.onBeforeQuit(event())
    await flush()
    expect(g.log).toEqual(['confirm:quit'])

    const again = event()
    g.guard.onBeforeQuit(again)
    expect(again.prevented).toBe(1)
    await flush()
    expect(g.log).toEqual(['confirm:quit', 'confirm:quit'])
  })

  it('asks once while a check is open, however many quits arrive', async () => {
    const g = guard()
    g.guard.onBeforeQuit(event())
    const repeat = event()
    g.guard.onBeforeQuit(repeat)
    expect(repeat.prevented).toBe(1)
    g.answer(false)
    await flush()
    expect(g.log).toEqual(['confirm:quit'])
  })

  it('treats a check that throws as a refusal', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log: string[] = []
    const quitGuard = new QuitGuard({
      confirm: () => Promise.reject(new Error('renderer gone')),
      suspendSaving: () => log.push('suspendSaving'),
      drain: async () => void log.push('drain'),
      quit: () => log.push('quit'),
      relaunch: () => log.push('relaunch'),
    })
    quitGuard.onBeforeQuit(event())
    await flush()
    expect(log).toEqual([])
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

// Review finding 2: the quit guard, the window close and the removal share one gate, so two prompts
// about the same buffers never stand open together.
describe('the shared guard gate', () => {
  it('holds the quit while another guard has the gate, and asks once it is free', async () => {
    let release: () => void = () => {}
    const held = guardGate.run(() => new Promise<void>((resolve) => (release = resolve)), undefined)
    const g = guard([true])

    const first = event()
    g.guard.onBeforeQuit(first)
    await flush()
    expect(first.prevented).toBe(1)
    expect(g.log).toEqual([])

    release()
    await held
    g.guard.onBeforeQuit(event())
    await flush()
    expect(g.log).toEqual(['confirm:quit', 'suspendSaving', 'drain', 'quit'])
  })

  it('holds the gate while its own check is open, so a removal answers at once', async () => {
    const g = guard()
    g.guard.onBeforeQuit(event())
    await flush()

    expect(await guardGate.run(async () => 'ran', 'busy')).toBe('busy')

    g.answer(false)
    await flush()
    expect(await guardGate.run(async () => 'ran', 'busy')).toBe('ran')
  })
})

describe('QuitGuard, during the drain', () => {
  it('asks nothing for a second quit while the approved one drains', async () => {
    const log: string[] = []
    let finishDrain: () => void = () => {}
    const quitGuard = new QuitGuard({
      confirm: async (purpose) => (log.push(`confirm:${purpose}`), true),
      suspendSaving: () => {},
      drain: () => new Promise<void>((resolve) => (finishDrain = resolve)),
      quit: () => log.push('quit'),
      relaunch: () => {},
    })
    quitGuard.onBeforeQuit(event())
    await flush()
    const repeat = event()
    quitGuard.onBeforeQuit(repeat)
    expect(repeat.prevented).toBe(1)
    finishDrain()
    await flush()
    expect(log).toEqual(['confirm:quit', 'quit'])
  })
})

describe('QuitGuard, restart (P9-R8)', () => {
  it('relaunches only once the quit is approved, before quitting', async () => {
    const g = guard([true])
    g.guard.restart()
    expect(g.log).toEqual(['quit'])
    g.guard.onBeforeQuit(event())
    await flush()
    expect(g.log).toEqual(['quit', 'confirm:quit', 'suspendSaving', 'drain', 'relaunch', 'quit'])
  })

  it('does nothing while another guard holds the gate, and leaves no relaunch pending', async () => {
    let release: () => void = () => {}
    const held = guardGate.run(() => new Promise<void>((resolve) => (release = resolve)), undefined)
    const g = guard([true])

    g.guard.restart()
    expect(g.log).toEqual([])

    release()
    await held
    g.guard.onBeforeQuit(event())
    await flush()
    expect(g.log).not.toContain('relaunch')
  })

  it('forgets a restart whose own quit the gate swallowed', async () => {
    const g = guard([true])
    g.guard.restart()
    expect(g.log).toEqual(['quit'])

    // Electron raises `before-quit` on a later turn, and another guard took the gate in the gap.
    let release: () => void = () => {}
    const held = guardGate.run(() => new Promise<void>((resolve) => (release = resolve)), undefined)
    g.guard.onBeforeQuit(event())
    await flush()
    release()
    await held

    g.guard.onBeforeQuit(event())
    await flush()
    expect(g.log).not.toContain('relaunch')
  })

  it('forgets a cancelled restart, so a later plain quit does not relaunch', async () => {
    const g = guard([false, true])
    g.guard.restart()
    g.guard.onBeforeQuit(event())
    await flush()
    g.guard.onBeforeQuit(event())
    await flush()
    expect(g.log).not.toContain('relaunch')
  })
})

describe('QuitGuard, isQuitting (P9-R3)', () => {
  it('says so from the moment the check approves, which is before the drain', async () => {
    const log: string[] = []
    let finishDrain: () => void = () => {}
    const quitGuard = new QuitGuard({
      confirm: async () => true,
      suspendSaving: () => {},
      drain: () => new Promise<void>((resolve) => (finishDrain = resolve)),
      quit: () => log.push('quit'),
      relaunch: () => {},
    })

    expect(quitGuard.isQuitting).toBe(false)
    quitGuard.onBeforeQuit(event())
    await flush()
    expect(quitGuard.isQuitting).toBe(true)
    expect(log).toEqual([])

    finishDrain()
    await flush()
    expect(log).toEqual(['quit'])
  })

  it('says no after a refused check, and after a close', async () => {
    const refused = guard([false])
    refused.guard.onBeforeQuit(event())
    await flush()
    expect(refused.guard.isQuitting).toBe(false)

    const closing = guard([true])
    closing.guard.onWindowClose(event(), { close: () => {} })
    await flush()
    expect(closing.guard.isQuitting).toBe(false)
  })
})

describe('QuitGuard, window close', () => {
  function window() {
    return { closes: 0, close() { this.closes += 1 } }
  }

  it('holds the close until the check approves it, then closes without asking again', async () => {
    const g = guard([true])
    const target = window()
    const first = event()
    g.guard.onWindowClose(first, target)
    expect(first.prevented).toBe(1)
    await flush()
    expect(g.log).toEqual(['confirm:close'])
    expect(target.closes).toBe(1)

    const second = event()
    g.guard.onWindowClose(second, target)
    expect(second.prevented).toBe(0)
  })

  it('keeps the window on a refused check', async () => {
    const g = guard([false])
    const target = window()
    g.guard.onWindowClose(event(), target)
    await flush()
    expect(target.closes).toBe(0)
  })

  it('lets the window close without a second check once a quit is approved', async () => {
    const g = guard([true])
    g.guard.onBeforeQuit(event())
    await flush()
    const close = event()
    g.guard.onWindowClose(close, window())
    expect(close.prevented).toBe(0)
    expect(g.log.filter((line) => line.startsWith('confirm'))).toEqual(['confirm:quit'])
  })
})

describe('confirmUnsaved', () => {
  const doc: DirtyDocument = { path: '/root/a.md', name: 'a.md', workspaceID: 'w1' }

  function asking(responses: number[]) {
    const asked: MessageBoxOptions[] = []
    return { asked, ask: async (options: MessageBoxOptions) => (asked.push(options), responses.shift() ?? 1) }
  }

  it('asks nothing when the renderer reports nothing dirty', async () => {
    const a = asking([])
    const saveDocuments = vi.fn()
    expect(await confirmUnsaved({ dirtyDocuments: async () => [], saveDocuments, ask: a.ask }, 'quit')).toBe(true)
    expect(a.asked).toEqual([])
  })

  it('asks whether to quit anyway when the renderer does not answer, with Cancel the default', async () => {
    const quit = asking([0])
    expect(await confirmUnsaved({ dirtyDocuments: async () => null, saveDocuments: vi.fn(), ask: quit.ask }, 'quit')).toBe(true)
    expect(quit.asked).toEqual([
      {
        type: 'warning',
        message: 'StewardX couldn’t check for unsaved changes. Quit anyway?',
        buttons: ['Quit', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      },
    ])

    const cancel = asking([1])
    expect(await confirmUnsaved({ dirtyDocuments: async () => null, saveDocuments: vi.fn(), ask: cancel.ask }, 'quit')).toBe(false)

    const close = asking([0])
    expect(await confirmUnsaved({ dirtyDocuments: async () => null, saveDocuments: vi.fn(), ask: close.ask }, 'close')).toBe(true)
    expect(close.asked[0]).toMatchObject({
      message: 'StewardX couldn’t check for unsaved changes. Close the window anyway?',
      buttons: ['Close', 'Cancel'],
    })
  })

  it('saves through the renderer on Save, and reports a failure with the consequence for the purpose', async () => {
    const a = asking([0, 0])
    const saveDocuments = vi.fn(async () => ({ cancelled: false, failed: [{ name: 'a.md', reason: 'EACCES: permission denied' }] }))
    expect(await confirmUnsaved({ dirtyDocuments: async () => [doc], saveDocuments, ask: a.ask }, 'close')).toBe(false)
    expect(saveDocuments).toHaveBeenCalledWith([doc])
    expect(a.asked[1]?.detail).toBe(
      'EACCES: permission denied. Closing the window was cancelled so your changes aren’t lost. a.md still has unsaved edits.',
    )
  })

  it('does not proceed when the save gets no answer', async () => {
    const a = asking([0])
    expect(await confirmUnsaved({ dirtyDocuments: async () => [doc], saveDocuments: async () => null, ask: a.ask }, 'quit')).toBe(false)
  })
})

describe('RendererRequests', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  type Listener = (event: { sender: unknown }, ...args: unknown[]) => void

  function wiring() {
    const listeners = new Map<string, Listener>()
    const ipc = { on: (channel: string, listener: Listener) => void listeners.set(channel, listener) }
    /** The `destroyed` and `render-process-gone` listeners a request left on the window. */
    const gone = new Map<string, Array<() => void>>()
    const sent: unknown[][] = []
    const contents = {
      isDestroyed: () => false,
      send: (...args: unknown[]) => void sent.push(args),
      once: (name: 'destroyed' | 'render-process-gone', listener: () => void) =>
        void gone.set(name, [...(gone.get(name) ?? []), listener]),
      removeListener: (name: 'destroyed' | 'render-process-gone', listener: () => void) =>
        void gone.set(name, (gone.get(name) ?? []).filter((candidate) => candidate !== listener)),
    }
    const listening = () => [...gone.values()].flat().length
    const reply = (sender: unknown, id: unknown, value: unknown) => listeners.get('lifecycle:reply')?.({ sender }, id, value)
    return { requests: new RendererRequests(ipc), contents, sent, gone, listening, reply }
  }

  it('resolves with the reply that carries its id, from the window it asked', async () => {
    const w = wiring()
    const pending = w.requests.request(w.contents, 'lifecycle:dirtyDocuments', null, RENDERER_ANSWER_MS)
    const [channel, id, arg] = w.sent[0]!
    expect([channel, arg]).toEqual(['lifecycle:dirtyDocuments', null])
    w.reply({}, id, ['from another sender'])
    w.reply(w.contents, 'another-id', ['wrong id'])
    w.reply(w.contents, id, ['right'])
    expect(await pending).toEqual(['right'])
    expect(w.listening()).toBe(0)
  })

  it('resolves null when no answer comes in time', async () => {
    vi.useFakeTimers()
    const w = wiring()
    const pending = w.requests.request(w.contents, 'lifecycle:dirtyDocuments', null, RENDERER_ANSWER_MS)
    vi.advanceTimersByTime(RENDERER_ANSWER_MS)
    expect(await pending).toBeNull()
    w.reply(w.contents, w.sent[0]![1], ['late'])
  })

  it('resolves null when the window goes away first, and at once for one already gone', async () => {
    const w = wiring()
    const pending = w.requests.request(w.contents, 'lifecycle:saveDocuments', [], null)
    w.gone.get('destroyed')![0]!()
    expect(await pending).toBeNull()
    expect(w.listening()).toBe(0)

    const gone = { ...w.contents, isDestroyed: () => true }
    expect(await w.requests.request(gone, 'lifecycle:saveDocuments', [], null)).toBeNull()
  })
})

describe('the renderer’s answers', () => {
  it('takes a well-formed dirty list, keeping only its three fields', () => {
    expect(asDirtyDocuments([{ path: '/a', name: 'a', workspaceID: 'w', extra: 1 }])).toEqual([
      { path: '/a', name: 'a', workspaceID: 'w' },
    ])
    expect(asDirtyDocuments([])).toEqual([])
  })

  it('counts a malformed dirty list as no answer', () => {
    expect(asDirtyDocuments(undefined)).toBeNull()
    expect(asDirtyDocuments([{ path: '/a', name: 'a' }])).toBeNull()
    expect(asDirtyDocuments([null])).toBeNull()
  })

  it('takes a well-formed save result and counts anything else as no answer', () => {
    expect(asSaveResult({ cancelled: false, failed: [{ name: 'a', reason: 'r', extra: 1 }] })).toEqual({
      cancelled: false,
      failed: [{ name: 'a', reason: 'r' }],
    })
    expect(asSaveResult({ cancelled: 'no', failed: [] })).toBeNull()
    expect(asSaveResult({ cancelled: false, failed: [{ name: 'a' }] })).toBeNull()
    expect(asSaveResult(null)).toBeNull()
  })
})

describe('RendererRequests, M1 and M2', () => {
  type Listener = (event: { sender: unknown }, ...args: unknown[]) => void

  function wiring() {
    const listeners = new Map<string, Listener>()
    const gone = new Map<string, () => void>()
    const contents = {
      isDestroyed: () => false,
      send: () => {},
      once: (name: 'destroyed' | 'render-process-gone', listener: () => void) => void gone.set(name, listener),
      removeListener: () => {},
    }
    const requests = new RendererRequests({ on: (channel: string, listener: Listener) => void listeners.set(channel, listener) })
    return { requests, contents, gone, ready: (sender: unknown) => listeners.get('lifecycle:ready')?.({ sender }) }
  }

  it('ends a pending request when the renderer process goes away, which does not destroy the webContents', async () => {
    const w = wiring()
    const pending = w.requests.request(w.contents, 'lifecycle:saveDocuments', [], null)
    w.gone.get('render-process-gone')!()
    expect(await pending).toBeNull()
  })

  it('knows a renderer only once it said it is ready', () => {
    const w = wiring()
    expect(w.requests.isReady(w.contents)).toBe(false)
    w.ready({})
    expect(w.requests.isReady(w.contents)).toBe(false)
    w.ready(w.contents)
    expect(w.requests.isReady(w.contents)).toBe(true)
  })
})

describe('unsavedIn', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  type Listener = (event: { sender: unknown }, ...args: unknown[]) => void

  function wiring(destroyed = false) {
    const listeners = new Map<string, Listener>()
    const sent: unknown[][] = []
    const contents = {
      isDestroyed: () => false,
      send: (...args: unknown[]) => void sent.push(args),
      once: () => {},
      removeListener: () => {},
    }
    const window = { destroyed, isDestroyed() { return this.destroyed }, webContents: contents }
    const requests = new RendererRequests({ on: (channel: string, listener: Listener) => void listeners.set(channel, listener) })
    const parents: unknown[] = []
    const show = async (parent: typeof window | undefined) => (parents.push(parent), 1)
    return { requests, window, sent, parents, show, ready: () => listeners.get('lifecycle:ready')?.({ sender: contents }) }
  }

  it('reports nothing unsaved for a renderer that has not said it is ready, without asking it', async () => {
    const w = wiring()
    expect(await unsavedIn(w.requests, w.window, w.show).dirtyDocuments()).toEqual([])
    expect(w.sent).toEqual([])
  })

  it('asks a ready renderer', async () => {
    const w = wiring()
    w.ready()
    void unsavedIn(w.requests, w.window, w.show).dirtyDocuments()
    expect(w.sent.map((args) => args[0])).toEqual(['lifecycle:dirtyDocuments'])
  })

  it('gives a ready renderer five seconds to answer, and no longer', async () => {
    vi.useFakeTimers()
    const w = wiring()
    w.ready()
    let answer: unknown = 'waiting'
    void unsavedIn(w.requests, w.window, w.show)
      .dirtyDocuments()
      .then((value) => (answer = value))

    // The literal, not `RENDERER_ANSWER_MS`: a bound taken from the module under test proves nothing.
    await vi.advanceTimersByTimeAsync(4_999)
    expect(answer).toBe('waiting')

    await vi.advanceTimersByTimeAsync(1)
    expect(answer).toBeNull()
  })

  it('scopes the question to the given workspaces, and to every one without them', async () => {
    const w = wiring()
    w.ready()
    const deps = unsavedIn(w.requests, w.window, w.show)
    void deps.dirtyDocuments(['a', 'a1'])
    void deps.dirtyDocuments()
    expect(w.sent.map((args) => args[2])).toEqual([['a', 'a1'], null])
  })

  it('reports nothing unsaved with no window, or a destroyed one', async () => {
    const w = wiring(true)
    w.ready()
    expect(await unsavedIn(w.requests, w.window, w.show).dirtyDocuments()).toEqual([])
    expect(await unsavedIn(w.requests, undefined, w.show).dirtyDocuments()).toEqual([])
  })

  it('shows the prompt with no parent once the window is destroyed', async () => {
    const w = wiring()
    const deps = unsavedIn(w.requests, w.window, w.show)
    await deps.ask({ message: 'first' })
    w.window.destroyed = true
    await deps.ask({ message: 'second' })
    expect(w.parents).toEqual([w.window, undefined])
  })
})
