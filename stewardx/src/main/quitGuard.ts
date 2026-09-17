import { randomUUID } from 'node:crypto'
import type { DirtyDocument, SaveDocumentsResult } from '../shared/unsavedChanges.ts'
import {
  CLOSE_CONSEQUENCE,
  confirmDiscarding,
  presentUnsaved,
  QUIT_CONSEQUENCE,
  reportSaveFailures,
  type Ask,
} from './unsavedPrompt.ts'

/** P9-R7: how long main waits for the renderer to list its unsaved buffers. */
export const RENDERER_ANSWER_MS = 5_000

export const REPLY_CHANNEL = 'lifecycle:reply'

export type GuardPurpose = 'quit' | 'close'

export interface UnsavedDeps {
  /** `null` when the renderer gave no answer in time. */
  dirtyDocuments(): Promise<readonly DirtyDocument[] | null>
  /** `null` when the renderer went away before it answered. */
  saveDocuments(documents: readonly DirtyDocument[]): Promise<SaveDocumentsResult | null>
  ask: Ask
}

/** P9-R6/R7: unsaved buffers only. A renderer that cannot answer gets a Quit anyway prompt, Cancel the default. */
export async function confirmUnsaved(deps: UnsavedDeps, purpose: GuardPurpose): Promise<boolean> {
  const dirty = await deps.dirtyDocuments()
  if (dirty === null) {
    const [question, go] = purpose === 'quit' ? ['Quit anyway?', 'Quit'] : ['Close the window anyway?', 'Close']
    const response = await deps.ask({
      type: 'warning',
      message: `StewardX couldn’t check for unsaved changes. ${question}`,
      buttons: [go, 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    })
    return response === 0
  }
  return confirmDiscarding({
    dirtyDocuments: dirty,
    present: (documents) => presentUnsaved(deps.ask, documents, purpose === 'quit' ? 'quitting' : 'closing'),
    saveAll: async (documents) => (await deps.saveDocuments(documents)) ?? { cancelled: true, failed: [] },
    onSaveFailure: (failures) =>
      reportSaveFailures(deps.ask, failures, purpose === 'quit' ? QUIT_CONSEQUENCE : CLOSE_CONSEQUENCE),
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
 * then the quit or the close is asked for again and let through. One check at a time: a second ⌘Q
 * while a prompt is up does nothing.
 */
export class QuitGuard {
  private quitApproved = false
  private readonly closeApproved = new WeakSet<object>()
  private checking = false
  private relaunchPending = false

  constructor(private readonly deps: QuitGuardDeps) {}

  onBeforeQuit(event: Preventable): void {
    if (this.quitApproved) return
    event.preventDefault()
    if (this.checking) return
    void this.check('quit', undefined, async () => {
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
    if (this.checking) return
    this.relaunchPending = true
    this.deps.quit()
  }

  /** On macOS a closed window drops the renderer and its buffers while the app runs on (P9-R6). */
  onWindowClose(event: Preventable, window: { close(): void }): void {
    if (this.quitApproved || this.closeApproved.has(window)) return
    event.preventDefault()
    if (this.checking) return
    void this.check('close', window, async () => {
      this.closeApproved.add(window)
      window.close()
    })
  }

  private async check(purpose: GuardPurpose, window: object | undefined, approved: () => Promise<void>): Promise<void> {
    this.checking = true
    try {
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
      // Still checking through the drain, so a second ⌘Q during it asks nothing.
      await approved()
    } finally {
      this.checking = false
    }
  }
}

interface ReplyChannel {
  on(channel: string, listener: (event: { sender: unknown }, ...args: unknown[]) => void): void
}

interface RendererContents {
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
  once(event: 'destroyed', listener: () => void): unknown
  removeListener(event: 'destroyed', listener: () => void): unknown
}

/**
 * Main asks, the renderer answers (P9-R7). Electron has no invoke from main to a renderer, so a
 * request is a send with an id, and the answer comes back on `lifecycle:reply` from the same
 * `webContents`.
 */
export class RendererRequests {
  private readonly pending = new Map<string, { sender: unknown; resolve: (value: unknown) => void }>()

  constructor(ipc: ReplyChannel) {
    ipc.on(REPLY_CHANNEL, (event, id, value) => {
      if (typeof id !== 'string') return
      const request = this.pending.get(id)
      if (request === undefined || request.sender !== event.sender) return
      request.resolve(value)
    })
  }

  /** `null` on no answer within `timeoutMs` (never, when `null`), or when the window goes away first. */
  request(contents: RendererContents, channel: string, arg: unknown, timeoutMs: number | null): Promise<unknown> {
    if (contents.isDestroyed()) return Promise.resolve(null)
    const id = randomUUID()
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: unknown): void => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        contents.removeListener('destroyed', gone)
        resolve(value)
      }
      const gone = (): void => finish(null)
      this.pending.set(id, { sender: contents, resolve: finish })
      contents.once('destroyed', gone)
      if (timeoutMs !== null) timer = setTimeout(gone, timeoutMs)
      contents.send(channel, id, arg)
    })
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
