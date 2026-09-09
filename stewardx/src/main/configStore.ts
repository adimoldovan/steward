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
