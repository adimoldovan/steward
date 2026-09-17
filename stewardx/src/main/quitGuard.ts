import type { MessageBoxOptions } from 'electron'
import { randomUUID } from 'node:crypto'
import type { DirtyDocument, SaveDocumentsResult } from '../shared/unsavedChanges.ts'
import {
  CLOSE_CONSEQUENCE,
  confirmDiscarding,
  presentUnsaved,
  QUIT_CONSEQUENCE,
  reportSaveFailures,
  type Ask,
  type UnsavedAction,
} from './unsavedPrompt.ts'

/** P9-R7: how long main waits for the renderer to list its unsaved buffers. */
export const RENDERER_ANSWER_MS = 5_000

export const REPLY_CHANNEL = 'lifecycle:reply'
export const READY_CHANNEL = 'lifecycle:ready'

export type GuardPurpose = 'quit' | 'close'

/**
 * One unsaved-changes prompt at a time, across the quit guard, the window close and the removal. Two
 * open at once would ask about the same buffers twice, save them twice, and stack two conflict
 * alerts in a viewer that holds one answer slot.
 */
class GuardGate {
  private busy = false

  get isBusy(): boolean {
    return this.busy
  }

  /** Runs `fn` alone, or answers `whenBusy` at once while another guard holds the gate. */
  async run<T>(fn: () => Promise<T>, whenBusy: T): Promise<T> {
    if (this.busy) return whenBusy
    this.busy = true
    try {
      return await fn()
    } finally {
      this.busy = false
    }
  }
}

export const guardGate = new GuardGate()

export interface UnsavedDeps {
  /** The buffers of the workspaces `ids`, or of every workspace when `null`. `null` when the renderer gave no answer in time. */
  dirtyDocuments(ids?: readonly string[] | null): Promise<readonly DirtyDocument[] | null>
  /** `null` when the renderer went away before it answered. */
  saveDocuments(documents: readonly DirtyDocument[]): Promise<SaveDocumentsResult | null>
  ask: Ask
}

/** P9-R6/R7: unsaved buffers only. A renderer that cannot answer gets an anyway prompt, Cancel the default. */
export async function confirmUnsaved(deps: UnsavedDeps, purpose: GuardPurpose): Promise<boolean> {
  const dirty = await deps.dirtyDocuments()
  if (dirty === null) {
    return purpose === 'quit'
      ? askAnyway(deps.ask, 'Quit anyway?', 'Quit')
      : askAnyway(deps.ask, 'Close the window anyway?', 'Close')
  }
  return purpose === 'quit'
    ? confirmSaving(deps, dirty, 'quitting', QUIT_CONSEQUENCE)
    : confirmSaving(deps, dirty, 'closing', CLOSE_CONSEQUENCE)
}

/** What a guard asks when the renderer could not list its buffers. Cancel is the default. */
export async function askAnyway(ask: Ask, question: string, go: string): Promise<boolean> {
  const response = await ask({
    type: 'warning',
    message: `StewardX couldn’t check for unsaved changes. ${question}`,
    buttons: [go, 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return response === 0
}

/** The Save All / Cancel / Don’t Save prompt, saving through the renderer. Nothing dirty proceeds without asking. */
export function confirmSaving(
  deps: UnsavedDeps,
  dirty: readonly DirtyDocument[],
  action: UnsavedAction,
  consequence: string,
): Promise<boolean> {
  return confirmDiscarding({
    dirtyDocuments: dirty,
    present: (documents) => presentUnsaved(deps.ask, documents, action),
    saveAll: async (documents) => (await deps.saveDocuments(documents)) ?? { cancelled: true, failed: [] },
    onSaveFailure: (failures) => reportSaveFailures(deps.ask, failures, consequence),
  })
}

export interface QuitGuardDeps {
  confirm(purpose: GuardPurpose, window?: object): Promise<boolean>
  suspendSaving(): void
  drain(): Promise<void>
  quit(): void
  relaunch(): void
}

interface Preventable {
  preventDefault(): void
}

/**
 * `before-quit` and the window's `close` are held with `preventDefault` until the check approves,
 * then the quit or the close is asked for again and let through. One prompt at a time, through
 * `guardGate`: a second ⌘Q while any guard's prompt is up does nothing.
 */
export class QuitGuard {
  private quitApproved = false
  private quitting = false
  private readonly closeApproved = new WeakSet<object>()
  private relaunchPending = false

  constructor(private readonly deps: QuitGuardDeps) {}

  /** P9-R3: the quit is going ahead, from the approval onwards. The launch restore stops on it. */
  get isQuitting(): boolean {
    return this.quitting
  }

  onBeforeQuit(event: Preventable): void {
    if (this.quitApproved) return
    event.preventDefault()
    void this.check('quit', undefined, async () => {
      this.quitting = true
      // Before the drain: its exits change the running set, and that must not reach the saved one.
      this.deps.suspendSaving()
      await this.deps.drain().catch((error: unknown) => console.warn('Could not drain the terminals', error))
      this.quitApproved = true
      if (this.relaunchPending) this.deps.relaunch()
      this.deps.quit()
    })
  }

  /** P9-R8. `app.relaunch()` cannot be taken back, so it is called only once the quit is approved. */
  restart(): void {
    if (guardGate.isBusy) return
    this.relaunchPending = true
    this.deps.quit()
  }

  /** On macOS a closed window drops the renderer and its buffers while the app runs on (P9-R6). */
  onWindowClose(event: Preventable, window: { close(): void }): void {
    if (this.quitApproved || this.closeApproved.has(window)) return
    event.preventDefault()
    void this.check('close', window, async () => {
      this.closeApproved.add(window)
      window.close()
    })
  }

  private check(purpose: GuardPurpose, window: object | undefined, approved: () => Promise<void>): Promise<void> {
    if (guardGate.isBusy) {
      // This quit is refused outright, and Electron raises `before-quit` a turn after `restart()`
      // asks for it — so a Restart that lands in a busy gap must not wait for the next quit (P9-R8).
      if (purpose === 'quit') this.relaunchPending = false
      return Promise.resolve()
    }
    return guardGate.run(async () => {
      let ok = false
      try {
        ok = await this.deps.confirm(purpose, window)
      } catch (error) {
        console.warn('Could not check for unsaved changes', error)
      }
      if (!ok) {
        this.relaunchPending = false
        return
      }
      // The gate is held through the drain, so a second ⌘Q during it asks nothing.
      await approved()
    }, undefined)
  }
}

interface QuitEvents {
  on(event: string, listener: (event: Preventable) => void): unknown
}

/**
 * P9-R5: the drain belongs to `before-quit`. A pty killed in `will-quit` can deliver its exit while
 * Node tears down, which aborts the app — so no `will-quit` handler is registered at all, and this
 * function is the only place either event name appears.
 */
export function registerQuitHandlers(app: QuitEvents, guard: QuitGuard): void {
  app.on('before-quit', (event) => guard.onBeforeQuit(event))
}

interface ReplyChannel {
  on(channel: string, listener: (event: { sender: unknown }, ...args: unknown[]) => void): void
}

type GoneEvent = 'destroyed' | 'render-process-gone'
const GONE_EVENTS: readonly GoneEvent[] = ['destroyed', 'render-process-gone']

interface RendererContents {
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
  once(event: GoneEvent, listener: () => void): unknown
  removeListener(event: GoneEvent, listener: () => void): unknown
}

/**
 * Main asks, the renderer answers (P9-R7). Electron has no invoke from main to a renderer, so a
 * request is a send with an id, and the answer comes back on `lifecycle:reply` from the same
 * `webContents`.
 */
export class RendererRequests {
  private readonly pending = new Map<string, { sender: unknown; resolve: (value: unknown) => void }>()
  private readonly ready = new WeakSet<object>()

  constructor(ipc: ReplyChannel) {
    ipc.on(READY_CHANNEL, (event) => {
      if (typeof event.sender === 'object' && event.sender !== null) this.ready.add(event.sender)
    })
    ipc.on(REPLY_CHANNEL, (event, id, value) => {
      if (typeof id !== 'string') return
      const request = this.pending.get(id)
      if (request === undefined || request.sender !== event.sender) return
      request.resolve(value)
    })
  }

  /** Whether the renderer has registered its answers. One that has not yet cannot hold an unsaved buffer. */
  isReady(contents: RendererContents): boolean {
    return this.ready.has(contents)
  }

  /**
   * `null` on no answer within `timeoutMs` (never, when `null`), or when the window or its renderer
   * process goes away first — a crashed renderer does not destroy its `webContents`.
   */
  request(contents: RendererContents, channel: string, arg: unknown, timeoutMs: number | null): Promise<unknown> {
    if (contents.isDestroyed()) return Promise.resolve(null)
    const id = randomUUID()
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: unknown): void => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        for (const name of GONE_EVENTS) contents.removeListener(name, gone)
        resolve(value)
      }
      const gone = (): void => finish(null)
      this.pending.set(id, { sender: contents, resolve: finish })
      for (const name of GONE_EVENTS) contents.once(name, gone)
      if (timeoutMs !== null) timer = setTimeout(gone, timeoutMs)
      contents.send(channel, id, arg)
    })
  }
}

interface RendererWindow {
  isDestroyed(): boolean
  readonly webContents: RendererContents
}

/**
 * The window's renderer holds every buffer. No window, a destroyed one, or a renderer that is not
 * ready yet has nothing unsaved. A prompt gets no parent once the window is gone.
 */
export function unsavedIn<W extends RendererWindow>(
  requests: RendererRequests,
  window: W | undefined,
  show: (parent: W | undefined, options: MessageBoxOptions) => Promise<number>,
): UnsavedDeps {
  const live = (): W | undefined => (window === undefined || window.isDestroyed() ? undefined : window)
  return {
    dirtyDocuments: async (ids = null) => {
      const contents = live()?.webContents
      if (contents === undefined || !requests.isReady(contents)) return []
      return asDirtyDocuments(await requests.request(contents, 'lifecycle:dirtyDocuments', ids, RENDERER_ANSWER_MS))
    },
    saveDocuments: async (documents) => {
      const contents = live()?.webContents
      if (contents === undefined) return null
      return asSaveResult(await requests.request(contents, 'lifecycle:saveDocuments', documents, null))
    },
    ask: (options) => show(live(), options),
  }
}

/** The renderer is not trusted to send a well-formed list; anything else counts as no answer. */
export function asDirtyDocuments(value: unknown): DirtyDocument[] | null {
  if (!Array.isArray(value)) return null
  const valid = value.every(
    (item: unknown) =>
      typeof item === 'object' &&
      item !== null &&
      typeof (item as DirtyDocument).path === 'string' &&
      typeof (item as DirtyDocument).name === 'string' &&
      typeof (item as DirtyDocument).workspaceID === 'string',
  )
  return valid ? value.map(({ path, name, workspaceID }: DirtyDocument) => ({ path, name, workspaceID })) : null
}

export function asSaveResult(value: unknown): SaveDocumentsResult | null {
  if (typeof value !== 'object' || value === null) return null
  const { cancelled, failed } = value as SaveDocumentsResult
  if (typeof cancelled !== 'boolean' || !Array.isArray(failed)) return null
  const valid = failed.every(
    (item: unknown) =>
      typeof item === 'object' && item !== null && typeof (item as { name: unknown }).name === 'string' && typeof (item as { reason: unknown }).reason === 'string',
  )
  return valid ? { cancelled, failed: failed.map(({ name, reason }) => ({ name, reason })) } : null
}
