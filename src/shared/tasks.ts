import { expandTilde, type Workspace } from './workspace.ts'

/** A Steward task: one row of the Tasks page, kept in `tasks.db`. */
export const TASK_STATUSES = ['todo', 'in-progress', 'done'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export interface Task {
  readonly id: number
  /** The id of a top-level workspace. */
  readonly project: string
  readonly name: string
  readonly description: string
  readonly status: TaskStatus
}

export type NewTask = Pick<Task, 'project' | 'name' | 'description'>
export type TaskChanges = Partial<Pick<Task, 'project' | 'name' | 'description' | 'status'>>

export function isTaskStatus(value: unknown): value is TaskStatus {
  return (TASK_STATUSES as readonly unknown[]).includes(value)
}

/** The worktree a task's start actions create. `issueIDForWorktree` reads `s-<id>` back out of it. */
export function taskWorktreeName(id: number): string {
  return `task-s-${id}`
}

/** `12` or `s-12`, as the issue skills pass it. */
export function parseTaskID(text: string): number | null {
  const match = /^(?:s-)?([1-9]\d*)$/.exec(text.trim())
  const id = match === null ? NaN : Number(match[1])
  return Number.isSafeInteger(id) ? id : null
}

export function validNewTask(value: unknown): NewTask | null {
  if (typeof value !== 'object' || value === null) return null
  const { project, name, description } = value as Record<string, unknown>
  if (typeof project !== 'string' || project === '') return null
  if (typeof name !== 'string' || name.trim() === '') return null
  if (typeof description !== 'string') return null
  return { project, name: name.trim(), description }
}

export function validTaskChanges(value: unknown): TaskChanges | null {
  if (typeof value !== 'object' || value === null) return null
  const { project, name, description, status } = value as Record<string, unknown>
  if (project !== undefined && (typeof project !== 'string' || project === '')) return null
  if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) return null
  if (description !== undefined && typeof description !== 'string') return null
  if (status !== undefined && !isTaskStatus(status)) return null
  return {
    ...(project === undefined ? {} : { project }),
    ...(name === undefined ? {} : { name: name.trim() }),
    ...(description === undefined ? {} : { description }),
    ...(status === undefined ? {} : { status }),
  }
}

/**
 * One folder and the project it belongs to. The app copies these into `tasks.db`, because the
 * command line tool can sit in a shared folder from which `workspaces.json` cannot be read.
 */
export interface ProjectRow {
  /** Absolute, with `~` expanded: the tool can run as an account with another home. */
  readonly path: string
  /** The top-level workspace's id and name, also for a worktree's folder. */
  readonly id: string
  readonly name: string
}

/** A row for each workspace and worktree, each pointing at its top-level workspace. */
export function projectRows(list: readonly Workspace[], home: string): ProjectRow[] {
  const byID = new Map(list.map((workspace) => [workspace.id, workspace]))
  return list.map((workspace) => {
    let root = workspace
    const seen = new Set<string>()
    while (root.parentID !== null && !seen.has(root.id)) {
      seen.add(root.id)
      const parent = byID.get(root.parentID)
      if (parent === undefined) break
      root = parent
    }
    return { path: expandTilde(workspace.path, home), id: root.id, name: root.name }
  })
}
