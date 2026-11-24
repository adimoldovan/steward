import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { addTask, getTask, listProjects, listTasks, TASKS_DATABASE, updateTask } from '../main/tasksStore.ts'
import { isWithin } from '../shared/filePath.ts'
import { isTaskStatus, parseTaskID, TASK_STATUSES, type ProjectRow, type Task } from '../shared/tasks.ts'

export const USAGE = `Usage:
  steward task list [--project <name>] [--status <status>] [--json]
  steward task show <id> [--json]
  steward task add [--project <name>] --name <text> [--description <text>] [--json]
  steward task update <id> [--project <name>] [--name <text>] [--description <text>] [--status <status>] [--json]

<id> is a number, with or without the s- prefix: 12 or s-12.
<status> is one of: ${TASK_STATUSES.join(', ')}.
<name> of a project is the name of a workspace in Steward. Without --project, add uses the
workspace that holds the current folder.`

export interface CliResult {
  readonly code: number
  readonly out: string
  readonly err: string
}

const ok = (out: string): CliResult => ({ code: 0, out, err: '' })
const fail = (err: string): CliResult => ({ code: 1, out: '', err })

/** The id of the project that holds `cwd`: the one whose folder is the longest path around it. */
export function projectForFolder(rows: readonly ProjectRow[], cwd: string): string | null {
  let found: ProjectRow | null = null
  for (const row of rows) {
    if (isWithin(cwd, row.path) && (found === null || row.path.length > found.path.length)) found = row
  }
  return found?.id ?? null
}

function text(task: Task, projectName: string): string {
  const head = `s-${task.id}  [${task.status}]  ${task.name}\nProject: ${projectName}`
  return task.description === '' ? head : `${head}\n\n${task.description}`
}

/**
 * The `steward` command, as a function of its arguments and the tasks folder. Exit code 1 is a
 * wrong command or an unknown task; 2 is a database that could not be read or written.
 */
export function runCli(argv: readonly string[], dir: string, cwd: string = process.cwd()): CliResult {
  try {
    return run(argv, dir, cwd)
  } catch (error) {
    return { code: 2, out: '', err: `steward: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function run(argv: readonly string[], dir: string, cwd: string): CliResult {
  let parsed
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        project: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        status: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    })
  } catch (error) {
    return fail(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`)
  }
  const { values, positionals } = parsed
  const [noun, verb, idText] = positionals
  if (values.help || positionals.length === 0) return ok(USAGE)
  if (noun !== 'task' || verb === undefined) return fail(USAGE)
  // A copy of this tool in another folder would otherwise make a second, empty database there.
  if (!existsSync(join(dir, TASKS_DATABASE))) {
    return fail(`${dir} has no ${TASKS_DATABASE}. Start Steward once, and run the steward tool it installs in its tasks folder.`)
  }

  const rows = listProjects(dir)
  const all = [...new Map(rows.map((row) => [row.id, { id: row.id, name: row.name }])).values()]
  const nameOf = (id: string): string => all.find((workspace) => workspace.id === id)?.name ?? id
  const show = (task: Task): CliResult =>
    ok(values.json ? JSON.stringify({ ...task, projectName: nameOf(task.project) }, null, 2) : text(task, nameOf(task.project)))

  let project: string | undefined
  if (values.project !== undefined) {
    const wanted = values.project.toLowerCase()
    project = all.find((workspace) => workspace.id === values.project || workspace.name.toLowerCase() === wanted)?.id
    if (project === undefined) {
      return fail(`No project named "${values.project}". Projects: ${all.map((workspace) => workspace.name).join(', ')}`)
    }
  }
  if (values.status !== undefined && !isTaskStatus(values.status)) {
    return fail(`Unknown status "${values.status}". Use one of: ${TASK_STATUSES.join(', ')}`)
  }
  const status = values.status as Task['status'] | undefined
  if (values.name?.trim() === '') return fail('The name is empty.')

  const needID = (): number | CliResult => {
    const id = idText === undefined ? null : parseTaskID(idText)
    return id ?? fail(`"${idText ?? ''}" is not a task id. Use a number, such as 12 or s-12.`)
  }
  const missing = (id: number): CliResult => fail(`No task s-${id}.`)

  switch (verb) {
    case 'list': {
      const tasks = listTasks(dir).filter(
        (task) => (project === undefined || task.project === project) && (status === undefined || task.status === status),
      )
      if (values.json) return ok(JSON.stringify(tasks.map((task) => ({ ...task, projectName: nameOf(task.project) })), null, 2))
      return ok(tasks.map((task) => `s-${task.id}\t${task.status}\t${nameOf(task.project)}\t${task.name}`).join('\n'))
    }
    case 'show': {
      const id = needID()
      if (typeof id !== 'number') return id
      const task = getTask(dir, id)
      return task === null ? missing(id) : show(task)
    }
    case 'add': {
      if (values.name === undefined) return fail(`add needs --name.\n\n${USAGE}`)
      const target = project ?? projectForFolder(rows, cwd)
      if (target === null) {
        return fail(`No project holds ${cwd}. Use --project. Projects: ${all.map((workspace) => workspace.name).join(', ')}`)
      }
      return show(addTask(dir, { project: target, name: values.name.trim(), description: values.description ?? '' }))
    }
    case 'update': {
      const id = needID()
      if (typeof id !== 'number') return id
      const task = updateTask(dir, id, {
        ...(project === undefined ? {} : { project }),
        ...(values.name === undefined ? {} : { name: values.name.trim() }),
        ...(values.description === undefined ? {} : { description: values.description }),
        ...(status === undefined ? {} : { status }),
      })
      return task === null ? missing(id) : show(task)
    }
    default:
      return fail(USAGE)
  }
}
