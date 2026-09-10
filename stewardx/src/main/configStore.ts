import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { decodeWorkspaceFile } from '../shared/decodeConfig.ts'
import type { Workspace } from '../shared/workspace.ts'
import { expandTilde, isArchived } from '../shared/workspace.ts'
import { configDir, stewardConfigDir } from './paths.ts'

export type ReadResult = { ok: true; workspaces: Workspace[] } | { ok: false; error: string }

const WORKSPACES_FILE = 'workspaces.json'
const SIDEBAR_STATE_FILE = 'sidebar-state.json'
const SPLIT_RATIO_FILE = 'split-ratio.json'
const DEFAULT_SPLIT_RATIO = 0.5
const WORD_WRAP_FILE = 'word-wrap.json'
/** `@AppStorage("editorWrapLines")`, whose default is `false` (survey-viewer §2). */
const DEFAULT_WORD_WRAP = false

async function isGitRepo(expandedPath: string): Promise<boolean> {
  try {
    await stat(join(expandedPath, '.git'))
    return true
  } catch {
    return false
  }
}

/** Never writes — Steward's config dir stays read-only. */
export async function readWorkspaces(): Promise<ReadResult> {
  const path = join(stewardConfigDir(), WORKSPACES_FILE)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, workspaces: [] }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }

  const decoded = decodeWorkspaceFile(text, path)
  if (!decoded.ok) return decoded
  return { ok: true, workspaces: decoded.workspaces }
}

/** Off the critical path: a workspace path on a dead mount stats slowly or hangs, and must not gate the sidebar. */
export async function readGitRepoIDs(): Promise<string[]> {
  const result = await readWorkspaces()
  if (!result.ok) return []

  const home = homedir()
  const active = result.workspaces.filter((workspace) => !isArchived(workspace))
  const gitFlags = await Promise.all(active.map((workspace) => isGitRepo(expandTilde(workspace.path, home))))
  return active.filter((_workspace, index) => gitFlags[index]).map((workspace) => workspace.id)
}

/** A broken or missing UI-state file must never stop the app from starting. */
export async function readCollapsedGroups(): Promise<string[]> {
  try {
    const text = await readFile(join(configDir(), SIDEBAR_STATE_FILE), 'utf8')
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed) || !parsed.every((name) => typeof name === 'string')) return []
    return parsed
  } catch {
    return []
  }
}

export async function writeCollapsedGroups(names: string[]): Promise<void> {
  const dir = configDir()
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, SIDEBAR_STATE_FILE), JSON.stringify(names), 'utf8')
}

function isRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1
}

/** One global number, not one per workspace: two terminal panes only ever want one remembered ratio. */
export async function readSplitRatio(): Promise<number> {
  try {
    const text = await readFile(join(configDir(), SPLIT_RATIO_FILE), 'utf8')
    const parsed: unknown = JSON.parse(text)
    return isRatio(parsed) ? parsed : DEFAULT_SPLIT_RATIO
  } catch {
    return DEFAULT_SPLIT_RATIO
  }
}

export async function writeSplitRatio(ratio: number): Promise<void> {
  if (!isRatio(ratio)) return
  const dir = configDir()
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, SPLIT_RATIO_FILE), JSON.stringify(ratio), 'utf8')
}

/** App-wide, like Steward's: one setting for the editor, not one per workspace or per file. */
export async function readWordWrap(): Promise<boolean> {
  try {
    const text = await readFile(join(configDir(), WORD_WRAP_FILE), 'utf8')
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'boolean' ? parsed : DEFAULT_WORD_WRAP
  } catch {
    return DEFAULT_WORD_WRAP
  }
}

export async function writeWordWrap(wrap: boolean): Promise<void> {
  const dir = configDir()
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, WORD_WRAP_FILE), JSON.stringify(wrap), 'utf8')
}
