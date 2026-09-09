import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/** Its own directory: the spike must never write to ~/.config/steward. */
export const logDir = path.join(os.homedir(), '.config', 'stewardx-spike')
export const logFile = path.join(logDir, 'log.jsonl')

export type Entry = { t: number; kind: string; [k: string]: unknown }

/** Synchronous on purpose: `openFolder` reloads the window out from under us. */
export function append(kind: string, data: Record<string, unknown> = {}): void {
  fs.mkdirSync(logDir, { recursive: true })
  fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), kind, ...data }) + '\n')
}

export function read(): Entry[] {
  try {
    return fs
      .readFileSync(logFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Entry)
  } catch {
    return []
  }
}

export function lastOf(kind: string): Entry | undefined {
  const all = read()
  for (let i = all.length - 1; i >= 0; i--) if (all[i].kind === kind) return all[i]
  return undefined
}
