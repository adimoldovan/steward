import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isTaskStatus, type NewTask, type ProjectRow, type Task, type TaskChanges } from '../shared/tasks.ts'

/**
 * The tasks database, `tasks.db` in the tasks folder: the config directory, or the folder set in
 * Steward Settings. The app and the `steward` CLI both come
 * through here, as separate processes, so each call opens the file, does one statement and closes
 * it: SQLite's file lock is what keeps two writers apart, and nothing holds it between calls.
 *
 * The journal stays in the default rollback mode. WAL needs shared memory, which a folder shared
 * into a VM does not give.
 */
export const TASKS_DATABASE = 'tasks.db'
/**
 * How long a statement waits for another process's lock. The wait is synchronous, so the app sets a
 * short one: its main process serves every window and terminal. The command line tool keeps this.
 */
let busyTimeoutMs = 3000

export function setBusyTimeout(milliseconds: number): void {
  busyTimeoutMs = milliseconds
}
// AUTOINCREMENT, so the id of a deleted task is never handed out again: `s-12` in an old commit
// message must not come to mean a different task.
const SCHEMA = `CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo'
)`
const PROJECTS_SCHEMA = 'CREATE TABLE IF NOT EXISTS projects (path TEXT PRIMARY KEY, id TEXT NOT NULL, name TEXT NOT NULL)'
const COLUMNS = 'id, project, name, description, status'

/**
 * Throws when `path` is a symbolic link. Another account can write to a shared tasks folder, and a
 * link left there would send this program's writes, made with this account's rights, to its target.
 */
function refuseSymlink(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) {
    throw new Error(`${path} is a symbolic link. Steward does not follow links in the tasks folder.`)
  }
}

function withDatabase<T>(dir: string, body: (db: DatabaseSync) => T): T {
  mkdirSync(dir, { recursive: true })
  refuseSymlink(join(dir, TASKS_DATABASE))
  const db = new DatabaseSync(join(dir, TASKS_DATABASE))
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    db.exec(SCHEMA)
    db.exec(PROJECTS_SCHEMA)
    return body(db)
  } finally {
    db.close()
  }
}

function toTask(row: Record<string, unknown>): Task {
  return {
    id: Number(row.id),
    project: String(row.project),
    name: String(row.name),
    description: String(row.description),
    status: isTaskStatus(row.status) ? row.status : 'todo',
  }
}

export function listTasks(dir: string): Task[] {
  return withDatabase(dir, (db) => db.prepare(`SELECT ${COLUMNS} FROM tasks ORDER BY id`).all().map(toTask))
}

export function getTask(dir: string, id: number): Task | null {
  return withDatabase(dir, (db) => {
    const row = db.prepare(`SELECT ${COLUMNS} FROM tasks WHERE id = ?`).get(id)
    return row === undefined ? null : toTask(row)
  })
}

export function addTask(dir: string, task: NewTask): Task {
  return withDatabase(dir, (db) => {
    const row = db
      .prepare(`INSERT INTO tasks (project, name, description) VALUES (?, ?, ?) RETURNING ${COLUMNS}`)
      .get(task.project, task.name, task.description)
    return toTask(row!)
  })
}

/** `null` when no task has that id. */
export function updateTask(dir: string, id: number, changes: TaskChanges): Task | null {
  return withDatabase(dir, (db) => {
    const row = db
      .prepare(
        `UPDATE tasks SET project = coalesce(?, project), name = coalesce(?, name),
           description = coalesce(?, description), status = coalesce(?, status)
         WHERE id = ? RETURNING ${COLUMNS}`,
      )
      .get(changes.project ?? null, changes.name ?? null, changes.description ?? null, changes.status ?? null, id)
    return row === undefined ? null : toTask(row)
  })
}

export function deleteTask(dir: string, id: number): boolean {
  return withDatabase(dir, (db) => db.prepare('DELETE FROM tasks WHERE id = ?').run(id).changes > 0)
}

export function listProjects(dir: string): ProjectRow[] {
  return withDatabase(dir, (db) =>
    db
      .prepare('SELECT path, id, name FROM projects ORDER BY name, path')
      .all()
      .map((row) => ({ path: String(row.path), id: String(row.id), name: String(row.name) })),
  )
}

/** Replaces the project list in one transaction, so the tool never reads half of it. */
export function syncProjects(dir: string, rows: readonly ProjectRow[]): void {
  withDatabase(dir, (db) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DELETE FROM projects')
      // A plain worktree shares its parent's folder, and both rows name the same project.
      const insert = db.prepare('INSERT OR IGNORE INTO projects (path, id, name) VALUES (?, ?, ?)')
      for (const row of rows) insert.run(row.path, row.id, row.name)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  })
}

/**
 * Makes the tasks folder ready for the command line tool: the tool itself at `bin/steward`, and the
 * project list in the database. The tool finds the database from its own path, which is why it is
 * installed beside it and not in the app bundle. Written beside the target and renamed over it: a
 * rename replaces a symlink where a write would follow it, and no reader sees half a file.
 *
 * File modes are left alone. A folder that another account uses must grant that account access
 * itself, through an inherited ACL: opening the database to every account here would
 * let any account on the machine write tasks that an agent later reads.
 */
export function prepareTasksFolder(dir: string, cliSource: string, rows: readonly ProjectRow[]): void {
  const bin = join(dir, 'bin')
  refuseSymlink(bin)
  mkdirSync(bin, { recursive: true })
  // A name nobody can guess, made with `wx`: a file or a link already at that name fails the write.
  const temp = join(bin, `.steward.${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, readFileSync(cliSource), { mode: 0o755, flag: 'wx' })
    renameSync(temp, join(bin, 'steward'))
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  syncProjects(dir, rows)
}
