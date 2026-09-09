import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/** Read-only. The spike reads the live Steward config and never writes it. */
export const configPath = path.join(os.homedir(), '.config', 'steward', 'workspaces.json')

export interface Workspace {
  id: string
  name: string
  path: string
  group?: string
  parentID?: string
  archivedAt?: string
  plainWorktree?: boolean
  remoteCommand?: string
}

export function load(): Workspace[] {
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { workspaces?: Workspace[] }
  return (raw.workspaces ?? []).filter((w) => !w.archivedAt && w.id && w.path)
}

export interface Group {
  name: string | undefined
  roots: Workspace[]
}

/** Steward's rule: a group sits where its first member sits; later members join it. */
export function group(all: Workspace[]): Group[] {
  const groups: Group[] = []
  const byName = new Map<string | undefined, Group>()
  for (const w of all) {
    if (w.parentID) continue
    let g = byName.get(w.group)
    if (!g) {
      g = { name: w.group, roots: [] }
      byName.set(w.group, g)
      groups.push(g)
    }
    g.roots.push(w)
  }
  return groups
}

export function worktreesOf(all: Workspace[], parent: Workspace): Workspace[] {
  return all.filter((w) => w.parentID === parent.id)
}
