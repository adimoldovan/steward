import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Workspace } from '../shared/workspace.ts'
import { isArchived } from '../shared/workspace.ts'
import { SerialQueue } from './serialQueue.ts'

const ACTIVE_WORKSPACES_FILE = 'active-workspaces.json'

/**
 * P9-R1: the set of workspace ids running when the app last quit or crashed, under `dir`
 * (`configDir()` — the caller's concern, not this module's). A missing or corrupt file reads as an
 * empty set, and the read never rewrites the file — a bad file is left for a human to look at
 * rather than silently replaced.
 */
export async function readActiveSet(dir: string): Promise<string[]> {
  try {
    const text = await readFile(join(dir, ACTIVE_WORKSPACES_FILE), 'utf8')
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return []
    const ids = (parsed as { ids?: unknown }).ids
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) return []
    return ids
  } catch {
    return []
  }
}

const writeQueue = new SerialQueue()

/**
 * Auxiliary-file-then-rename, one at a time through `writeQueue` — the same pattern
 * `configStore.ts` uses for `workspaces.json`, so two overlapping saves can't interleave and leave
 * the file half-written.
 */
export function saveActiveSet(dir: string, ids: Iterable<string>): Promise<void> {
  const list = [...ids]
  return writeQueue.run(async () => {
    const path = join(dir, ACTIVE_WORKSPACES_FILE)
    const tempPath = join(dir, `.${ACTIVE_WORKSPACES_FILE}.${process.pid}.${randomUUID()}.tmp`)
    await mkdir(dir, { recursive: true })
    try {
      await writeFile(tempPath, JSON.stringify({ ids: list }))
      await rename(tempPath, path)
    } catch (error) {
      await rm(tempPath, { force: true })
      throw error
    }
  })
}

/** Config order, unknown ids dropped — the ids in `saved` that still name a workspace, in `workspaces`'s own order. */
export function restorableIDs(saved: readonly string[], workspaces: readonly Workspace[]): string[] {
  const known = new Set(saved)
  return workspaces.filter((workspace) => known.has(workspace.id)).map((workspace) => workspace.id)
}

/**
 * P9-R4: the process-wide claim and the two save rules, ported from `ActiveWorkspaceRestore`'s
 * static flags. `onRunningChanged` is the "save on every transition" hook; `endRestore` is the
 * unconditional write at the end of a restore (Swift's `record`). `suspendSaving` is quit's half of
 * the same rule: once called, no later `onRunningChanged` may overwrite the set with whatever is
 * left mid-teardown.
 */
export class ActiveSetRecorder {
  private restoring = false
  private hasRestored = false
  private suspended = false

  constructor(private readonly save: (ids: string[]) => Promise<void>) {}

  get isRestoring(): boolean {
    return this.restoring
  }

  onRunningChanged(running: ReadonlySet<string>): void {
    if (this.restoring || this.suspended) return
    this.save([...running]).catch((error: unknown) => {
      console.warn('Could not save the active workspace set', error)
    })
  }

  /** One restore per instance, mirroring the Swift statics being process-wide. */
  beginRestore(): boolean {
    if (this.hasRestored) return false
    this.hasRestored = true
    this.restoring = true
    return true
  }

  /** `opened.isEmpty` writes nothing — a config that failed to parse must not erase the remembered set — and neither does a restore a quit overtook. */
  endRestore(running: ReadonlySet<string>, opened: ReadonlySet<string>): void {
    this.restoring = false
    if (opened.size === 0 || this.suspended) return
    this.save([...running]).catch((error: unknown) => {
      console.warn('Could not save the active workspace set', error)
    })
  }

  suspendSaving(): void {
    this.suspended = true
  }
}

export interface RestoreDeps {
  lookup(id: string): Promise<Workspace | undefined>
  spawn(workspace: Workspace): void
  sleep(ms: number): Promise<void>
  staggerMs: number
  cancelled(): boolean
}

/**
 * P9-R3: spawns `ids` in order, pacing *spawns* rather than iterations — no wait before the first
 * spawn, a skipped id costs no slot. Each workspace is looked up again at its own turn (not
 * captured once up front), so a mid-restore delete or settings edit is picked up, and a missing or
 * archived workspace is skipped.
 */
export async function restore(ids: readonly string[], deps: RestoreDeps): Promise<void> {
  let spawnedLast = false
  for (const id of ids) {
    if (spawnedLast) {
      await deps.sleep(deps.staggerMs)
      if (deps.cancelled()) return
    }
    spawnedLast = false
    const workspace = await deps.lookup(id)
    if (workspace === undefined || isArchived(workspace)) continue
    deps.spawn(workspace)
    spawnedLast = true
  }
}

export interface LaunchRestoreDeps {
  recorder: ActiveSetRecorder
  readSaved(): Promise<string[]>
  /** The live config; `null` when it cannot be read, which restores nothing or skips that turn's id. */
  readWorkspaces(): Promise<Workspace[] | null>
  open(workspace: Workspace, all: readonly Workspace[]): void
  running(): readonly string[]
  sleep(ms: number): Promise<void>
  cancelled(): boolean
}

/** The whole launch restore: claim it, walk the remembered ids against a fresh read at each turn, then record. */
export async function restoreAtLaunch(deps: LaunchRestoreDeps): Promise<void> {
  if (!deps.recorder.beginRestore()) return
  const opened = new Set<string>()
  try {
    const initial = await deps.readWorkspaces()
    const ids = initial === null ? [] : restorableIDs(await deps.readSaved(), initial)
    let latest: readonly Workspace[] = initial ?? []
    await restore(ids, {
      lookup: async (id) => {
        const list = await deps.readWorkspaces()
        if (list === null) return undefined
        latest = list
        return list.find((workspace) => workspace.id === id)
      },
      spawn: (workspace) => {
        // One workspace that throws costs only its own id, as a failed spawn does (P9-R2).
        try {
          deps.open(workspace, latest)
          opened.add(workspace.id)
        } catch (error) {
          console.warn('Could not restore a workspace', error)
        }
      },
      sleep: deps.sleep,
      staggerMs: 1000,
      cancelled: deps.cancelled,
    })
  } finally {
    deps.recorder.endRestore(new Set(deps.running()), opened)
  }
}
