import type { LinearLookupResult } from '../shared/linearIssue.ts'
import { isValid } from '../shared/linearIssueId.ts'
import type { LinearKeyStatus } from '../shared/linearKey.ts'
import { deriveLinearWorktreeName } from '../shared/linearWorktreeName.ts'
import { linearKeyStatus, saveLinearKey } from './linearKeyStore.ts'
import { lookUpLinearIssue } from './linearLookup.ts'
import type { LinearLookupOptions } from './linearLookup.ts'

export interface LinearIpcWiring {
  /** Injected encryption, directory and `fetch`, so no test reaches real `safeStorage` or Linear. */
  readonly options?: LinearLookupOptions
  handle(channel: string, handler: (...args: unknown[]) => unknown): void
}

/**
 * The New Worktree sheet's Linear tab. The key crosses IPC once, inward, to be saved; no channel
 * returns it, and a status is only `configured`, `notConfigured` or `denied`. An identifier that fails
 * `isValid` sends no request.
 */
export function wireLinear(wiring: LinearIpcWiring): void {
  const options = wiring.options ?? {}

  wiring.handle('linear:keyStatus', (): Promise<LinearKeyStatus> => linearKeyStatus(options))

  // The store deletes on a blank key; over IPC a blank entry must never clear a stored one.
  wiring.handle('linear:saveKey', async (key): Promise<boolean> =>
    typeof key === 'string' && key.trim() !== '' ? saveLinearKey(key, options) : false,
  )

  wiring.handle('linear:lookUp', async (identifier): Promise<LinearLookupResult | null> => {
    if (typeof identifier !== 'string' || !isValid(identifier)) return null
    const read = await lookUpLinearIssue(identifier, options)
    if (read.status !== 'ok') return { status: 'unavailable', message: read.message }
    return {
      status: 'ok',
      title: read.issue.title,
      worktreeName: deriveLinearWorktreeName(read.issue.branchName, read.issue.identifier),
    }
  })
}
