import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../../src/cli/tasksCli.ts'
import {
  addTask,
  deleteTask,
  getTask,
  listProjects,
  listTasks,
  prepareTasksFolder,
  syncProjects,
  updateTask,
} from '../../../src/main/tasksStore.ts'

/** Runs once, after Steward has checked `tasks.db` and before SQLite opens it: where another account's swap would land. */
const race = vi.hoisted(() => ({ swap: null as (() => void) | null }))

vi.mock('node:sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:sqlite')>()
  class DatabaseSync extends actual.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof actual.DatabaseSync>) {
      race.swap?.()
      race.swap = null
      super(...args)
    }
  }
  return { ...actual, DatabaseSync }
})

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'steward-tasks-'))
  syncProjects(dir, [
    { path: '/code/steward', id: 'w1', name: 'Steward' },
    { path: '/code/other', id: 'w2', name: 'Other' },
    { path: '/code/steward-worktrees/a', id: 'w1', name: 'Steward' },
  ])
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('tasksStore', () => {
  it('adds, reads, updates and deletes a task', () => {
    const task = addTask(dir, { project: 'w1', name: 'First', description: 'why' })
    expect(task).toEqual({ id: 1, project: 'w1', name: 'First', description: 'why', status: 'todo' })
    expect(updateTask(dir, 1, { status: 'done' })).toEqual({ ...task, status: 'done' })
    expect(getTask(dir, 1)?.name).toBe('First')
    expect(updateTask(dir, 9, { status: 'done' })).toBeNull()
    expect(deleteTask(dir, 1)).toBe(true)
    expect(deleteTask(dir, 1)).toBe(false)
    expect(listTasks(dir)).toEqual([])
  })

  it('never gives the id of a deleted task to a new one', () => {
    addTask(dir, { project: 'w1', name: 'First', description: '' })
    deleteTask(dir, 1)
    expect(addTask(dir, { project: 'w1', name: 'Second', description: '' }).id).toBe(2)
  })
})

describe('prepareTasksFolder', () => {
  it('installs the tool and replaces the project list', () => {
    const source = join(dir, 'steward.cjs')
    writeFileSync(source, '#!/usr/bin/env node\n')
    const folder = join(dir, 'shared', 'steward')
    prepareTasksFolder(folder, source, [{ path: '/code/old', id: 'w8', name: 'Old' }])
    prepareTasksFolder(folder, source, [{ path: '/code/new', id: 'w9', name: 'New' }])
    expect(statSync(join(folder, 'bin', 'steward')).mode & 0o100, 'its owner can run it').toBe(0o100)
    expect(listProjects(folder)).toEqual([{ path: '/code/new', id: 'w9', name: 'New' }])
  })
})

describe('an install that fails', () => {
  it('throws and leaves no temporary file', () => {
    const source = join(dir, 'steward.cjs')
    writeFileSync(source, '')
    // A folder where the tool must go: the rename over it fails.
    mkdirSync(join(dir, 'bin', 'steward'), { recursive: true })
    expect(() => prepareTasksFolder(dir, source, [])).toThrow()
    expect(readdirSync(join(dir, 'bin'))).toEqual(['steward'])
  })
})

describe('a symbolic link in the tasks folder', () => {
  it('is not followed: not at tasks.db, not at bin', () => {
    const target = join(dir, 'target')
    mkdirSync(target)
    const source = join(dir, 'steward.cjs')
    writeFileSync(source, '')

    const linkedDatabase = join(dir, 'linked-database')
    mkdirSync(linkedDatabase)
    symlinkSync(join(target, 'other.db'), join(linkedDatabase, 'tasks.db'))
    expect(() => listTasks(linkedDatabase)).toThrow('is a symbolic link')
    expect(existsSync(join(target, 'other.db'))).toBe(false)

    const linkedBin = join(dir, 'linked-bin')
    mkdirSync(linkedBin)
    symlinkSync(target, join(linkedBin, 'bin'))
    expect(() => prepareTasksFolder(linkedBin, source, [])).toThrow('is a symbolic link')
    expect(existsSync(join(target, 'steward'))).toBe(false)

    // Positive control: a link at bin/steward itself is replaced, and its target is left alone.
    const linkedTool = join(dir, 'linked-tool')
    mkdirSync(join(linkedTool, 'bin'), { recursive: true })
    writeFileSync(join(target, 'victim'), 'keep')
    symlinkSync(join(target, 'victim'), join(linkedTool, 'bin', 'steward'))
    prepareTasksFolder(linkedTool, source, [])
    expect(readFileSync(join(target, 'victim'), 'utf8')).toBe('keep')
    expect(lstatSync(join(linkedTool, 'bin', 'steward')).isSymbolicLink()).toBe(false)
    expect(readdirSync(join(linkedTool, 'bin')), 'no temporary file stays').toEqual(['steward'])
  })
})

describe('tasks.db swapped for a symbolic link just before SQLite opens it', () => {
  function swapFor(target: string): void {
    race.swap = () => {
      rmSync(join(dir, 'tasks.db'))
      symlinkSync(target, join(dir, 'tasks.db'))
    }
  }

  it('makes no file at the target', () => {
    const target = join(dir, 'new.db')
    swapFor(target)
    expect(() => listTasks(dir)).toThrow()
    expect(race.swap, 'the swap ran').toBeNull()
    expect(existsSync(target)).toBe(false)
  })

  it('writes nothing to a file at the target', () => {
    const target = join(dir, 'empty')
    writeFileSync(target, '')
    swapFor(target)
    expect(() => addTask(dir, { project: 'w1', name: 'x', description: '' })).toThrow('is a symbolic link')
    expect(race.swap, 'the swap ran').toBeNull()
    expect(statSync(target).size).toBe(0)
  })
})

describe('the files SQLite uses', () => {
  it('refuses a tasks.db that is not a regular file', () => {
    rmSync(join(dir, 'tasks.db'))
    execFileSync('mkfifo', [join(dir, 'tasks.db')])
    expect(() => listTasks(dir)).toThrow('is not a regular file')
  })

  // In a child process: without the check, SQLite waits on the pipe and no Vitest timeout can stop it.
  it('refuses a named pipe at tasks.db-journal', () => {
    execFileSync('mkfifo', [join(dir, 'tasks.db-journal')])
    const store = new URL('../../../src/main/tasksStore.ts', import.meta.url).href
    const script = `import { listTasks } from ${JSON.stringify(store)}; listTasks(${JSON.stringify(dir)})`
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' })
    expect(child.stderr).toContain('is not a regular file')
  })

  it('refuses a tasks.db that is a hard link to another file', () => {
    const target = join(dir, 'victim')
    writeFileSync(target, '')
    rmSync(join(dir, 'tasks.db'))
    linkSync(target, join(dir, 'tasks.db'))
    expect(() => listTasks(dir)).toThrow('has another name')
    expect(statSync(target).size).toBe(0)
  })

  it.each(['-journal', '-wal', '-shm'])('refuses a hard link at tasks.db%s', (suffix) => {
    if (suffix !== '-journal') {
      // The mode is stored in the file, so the other account can turn on the one Steward never uses.
      const db = new DatabaseSync(join(dir, 'tasks.db'))
      db.exec('PRAGMA journal_mode = WAL')
      db.close()
    }
    const target = join(dir, 'victim')
    const before = Buffer.alloc(10_000)
    writeFileSync(target, before)
    linkSync(target, join(dir, `tasks.db${suffix}`))
    expect(() => addTask(dir, { project: 'w1', name: 'x', description: '' })).toThrow('has another name')
    expect(readFileSync(target).equals(before), 'the target is untouched').toBe(true)
  })

  it('does not write through a symbolic link at tasks.db-journal', () => {
    const target = join(dir, 'victim')
    const journal = join(dir, 'tasks.db-journal')
    writeFileSync(target, '')
    symlinkSync(target, journal)
    const add = () => addTask(dir, { project: 'w1', name: 'x', description: '' })
    expect(add).toThrow()
    expect(statSync(target).size).toBe(0)
    // Positive control: the same write goes through without the link.
    rmSync(journal)
    expect(add().id).toBe(1)
  })

  it('opens a folder whose name holds URL characters, through a symbolic link too', () => {
    const folder = join(dir, 'a b#c?d%20é')
    addTask(folder, { project: 'w1', name: 'x', description: '' })
    expect(existsSync(join(folder, 'tasks.db'))).toBe(true)
    symlinkSync(folder, join(dir, 'alias'))
    expect(listTasks(join(dir, 'alias'))).toHaveLength(1)
  })

  it.skipIf(process.getuid?.() === 0)('reads a database it may not write', () => {
    addTask(dir, { project: 'w1', name: 'x', description: '' })
    chmodSync(join(dir, 'tasks.db'), 0o444)
    expect(listTasks(dir)).toHaveLength(1)
  })
})

describe('steward task', () => {
  it('adds a task to a project by name and shows it by its s- id', () => {
    const added = runCli(['task', 'add', '--project', 'steward', '--name', 'Fix the row', '--description', 'It is wrong.'], dir)
    expect(added).toEqual({ code: 0, out: 's-1  [todo]  Fix the row\nProject: Steward\n\nIt is wrong.', err: '' })
    expect(runCli(['task', 'show', 's-1'], dir).out).toBe(added.out)
    expect(JSON.parse(runCli(['task', 'show', '1', '--json'], dir).out)).toEqual({
      id: 1,
      project: 'w1',
      projectName: 'Steward',
      name: 'Fix the row',
      description: 'It is wrong.',
      status: 'todo',
    })
  })

  it('updates the status and filters the list by it', () => {
    runCli(['task', 'add', '--project', 'Steward', '--name', 'One'], dir)
    runCli(['task', 'add', '--project', 'Other', '--name', 'Two'], dir)
    expect(runCli(['task', 'update', 's-2', '--status', 'in-progress'], dir).out).toContain('[in-progress]')
    expect(runCli(['task', 'list'], dir).out).toBe('s-1\ttodo\tSteward\tOne\ns-2\tin-progress\tOther\tTwo')
    expect(runCli(['task', 'list', '--status', 'todo'], dir).out).toBe('s-1\ttodo\tSteward\tOne')
    expect(runCli(['task', 'list', '--project', 'other'], dir).out).toBe('s-2\tin-progress\tOther\tTwo')
  })

  it('adds to the project that holds the current folder, and a worktree counts as its parent', () => {
    const add = (cwd: string) => runCli(['task', 'add', '--name', 'x'], dir, cwd)
    expect(add('/code/other/src').out).toContain('Project: Other')
    expect(add('/code/steward-worktrees/a').out).toContain('Project: Steward')
    expect(add('/code/steward-worktrees').err).toContain('No project holds')
    expect(add('/code/otherwise').err).toContain('No project holds')
  })

  it('refuses a folder with no database, and makes none there', () => {
    const elsewhere = join(dir, 'elsewhere')
    mkdirSync(elsewhere)
    const result = runCli(['task', 'list'], elsewhere)
    expect(result.code).toBe(1)
    expect(result.err).toContain('has no tasks.db')
    expect(existsSync(join(elsewhere, 'tasks.db'))).toBe(false)
  })

  it('answers a database it cannot read with one line and exit code 2', () => {
    writeFileSync(join(dir, 'tasks.db'), 'this is not a database, and it is long enough to have a header')
    const result = runCli(['task', 'list'], dir)
    expect(result.code).toBe(2)
    expect(result.err).toMatch(/^steward: .+$/)
    // Positive control: the same command reads a good database.
    rmSync(join(dir, 'tasks.db'))
    syncProjects(dir, [])
    expect(runCli(['task', 'list'], dir).code).toBe(0)
  })

  it.each([
    [['task', 'show', 's-99999999999999999999'], 'is not a task id'],
    [['task', 'show', 's-9'], 'No task s-9.'],
    [['task', 'show', 'g-9'], 'is not a task id'],
    [['task', 'add', '--project', 'nope', '--name', 'x'], 'No project named "nope". Projects: Other, Steward'],
    [['task', 'add', '--project', 'a-worktree', '--name', 'x'], 'No project named'],
    [['task', 'add', '--project', 'Steward'], 'add needs --name'],
    [['task', 'update', '1', '--status', 'finished'], 'Unknown status "finished"'],
    [['task', 'frobnicate'], 'Usage:'],
    [['task', 'list', '--nope'], 'Usage:'],
  ])('fails %j with a message', (argv, message) => {
    const result = runCli(argv, dir)
    expect(result.code).toBe(1)
    expect(result.err).toContain(message)
  })
})
