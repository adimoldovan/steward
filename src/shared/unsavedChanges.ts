/**
 * P9-R7: what main and the renderer say to each other about unsaved buffers. A document is named by
 * its workspace as well as its path, because two workspaces can share a folder and each keep its
 * own buffer of the same file.
 */
export interface DirtyDocument {
  readonly path: string
  /** The file name the prompts show. */
  readonly name: string
  readonly workspaceID: string
}

export interface SaveFailure {
  readonly name: string
  readonly reason: string
}

/** `cancelled`: a conflict prompt was cancelled. `failed` can hold writes that failed before it. */
export interface SaveDocumentsResult {
  readonly cancelled: boolean
  readonly failed: readonly SaveFailure[]
}

export type ConflictChoice = 'overwrite' | 'keepDisk' | 'cancel'

export type SaveAttempt =
  | { readonly outcome: 'written' }
  | { readonly outcome: 'conflict' }
  | { readonly outcome: 'failed'; readonly reason: string }

/**
 * `SaveChangesGuard.saveAll`: each document in turn. A conflict asks; Overwrite force-writes, Keep
 * Disk Version leaves the file and the buffer alone and goes on, Cancel stops at once.
 */
export async function saveAll(
  documents: readonly DirtyDocument[],
  save: (document: DirtyDocument, force: boolean) => Promise<SaveAttempt>,
  resolveConflict: (document: DirtyDocument) => Promise<ConflictChoice>,
): Promise<SaveDocumentsResult> {
  const failed: SaveFailure[] = []
  for (const document of documents) {
    let attempt = await save(document, false)
    if (attempt.outcome === 'conflict') {
      const choice = await resolveConflict(document)
      if (choice === 'cancel') return { cancelled: true, failed }
      if (choice === 'keepDisk') continue
      attempt = await save(document, true)
    }
    if (attempt.outcome === 'failed') failed.push({ name: document.name, reason: attempt.reason })
  }
  return { cancelled: false, failed }
}
