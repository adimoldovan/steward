import { readLinearIssue } from './linearIssue.ts'
import type { LinearIssueReadResult } from './linearIssue.ts'
import { readLinearKey } from './linearKeyStore.ts'
import type { LinearKeyStoreOptions } from './linearKeyStore.ts'

/**
 * The New Worktree sheet's Linear lookup (survey §9, security property 5). The only consumer of the
 * stored key: without a readable key no request is built or sent.
 */

export const NO_LINEAR_KEY_MESSAGE = 'No Linear API key set.'
export const LINEAR_KEY_DENIED_MESSAGE = 'macOS denied access to the stored Linear key.'

export interface LinearLookupOptions extends LinearKeyStoreOptions {
  readonly fetchFn?: typeof fetch
}

export async function lookUpLinearIssue(identifier: string, options: LinearLookupOptions = {}): Promise<LinearIssueReadResult> {
  const stored = await readLinearKey(options)
  if (stored.kind === 'key') return readLinearIssue(identifier, stored.key, options.fetchFn)
  if (stored.kind === 'notConfigured') return { status: 'unavailable', message: NO_LINEAR_KEY_MESSAGE }
  return { status: 'unavailable', message: LINEAR_KEY_DENIED_MESSAGE }
}
