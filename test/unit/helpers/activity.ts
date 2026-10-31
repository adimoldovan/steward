import { mkdtempSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { flushActivityLog, readActivityLog, resetActivityMemory, setActivityLogDirectory } from '../../../src/main/activityLog.ts'

/** Points the activity log at a new, empty folder under the suite's `HOME` sink, and returns it. */
export function freshActivityLog(): string {
  const directory = mkdtempSync(join(homedir(), 'activity-'))
  setActivityLogDirectory(directory)
  resetActivityMemory()
  return directory
}

export type RecordedOutcome = { type: 'exited'; code: number } | { type: 'launchFailed' } | { type: 'timedOut' }

export interface RecordedRun {
  readonly command: string
  readonly outcome: RecordedOutcome
  /** The entry's body, with the `(no output)` and `(no error message)` placeholders read as empty. */
  readonly output: string
}

function outcomeOf(label: string): RecordedOutcome {
  if (label === 'ok') return { type: 'exited', code: 0 }
  if (label === 'launch failed') return { type: 'launchFailed' }
  if (label === 'timed out') return { type: 'timedOut' }
  return { type: 'exited', code: Number(label.replace('exit ', '')) }
}

/** The runs written to `key`'s log, newest first. Assumes single-line commands. */
export async function recordedRuns(key: string): Promise<RecordedRun[]> {
  await flushActivityLog()
  const text = await readActivityLog(key)
  return text
    .split(/^── (?=\d{4}-\d\d-\d\d \d\d:\d\d:\d\d · )/m)
    .filter((block) => block.length > 0)
    .map((block) => {
      const [header = '', commandLine = '', ...rest] = block.replace(/\n\n$/, '').split('\n')
      const body = rest.join('\n')
      return {
        command: commandLine.replace(/^\$ /, ''),
        outcome: outcomeOf(header.split(' · ')[1] ?? ''),
        output: body === '(no output)' || body === '(no error message)' ? '' : body,
      }
    })
    .reverse()
}
