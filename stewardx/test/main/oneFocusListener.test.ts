import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * P7-R8 — one `browser-window-focus` listener. `ipc.ts` shares a single `foregroundRefresh` that
 * every foreground-return refresher hangs off, after two identical subscriptions were merged. A
 * poller that subscribes on its own brings back the duplicate, and its refresh would fire outside
 * the shared 60s throttle.
 *
 * The check matches a subscribing call, not the event's name: several comments name the event, and
 * a check on the bare string would fail on them.
 *
 * Proven by violation: a throwaway `src/main/violator.ts` calling
 * `app.on('browser-window-focus', () => undefined)` reddened the count, and one calling
 * `app.once("browser-window-focus", …)` reddened it again. Both were removed.
 */

const SOURCE_ROOT = join(import.meta.dirname, '..', '..', 'src')

const FOCUS_SUBSCRIPTION =
  /\.(?:on|once|addListener|prependListener|prependOnceListener)\(\s*['"`]browser-window-focus['"`]/g

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return sourceFiles(path)
      return entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) ? [path] : []
    }),
  )
  return files.flat()
}

describe('one browser-window-focus listener (P7-R8)', () => {
  it('subscribes exactly once across src/, in main/ipc.ts', async () => {
    const subscriptions: string[] = []
    for (const path of await sourceFiles(SOURCE_ROOT)) {
      const text = await readFile(path, 'utf8')
      const module = relative(SOURCE_ROOT, path).split(sep).join('/')
      for (const _match of text.matchAll(FOCUS_SUBSCRIPTION)) subscriptions.push(module)
    }

    expect(subscriptions).toEqual(['main/ipc.ts'])
  })

  it('reads calls, not mentions of the event in comments', async () => {
    const mentioners: string[] = []
    for (const path of await sourceFiles(SOURCE_ROOT)) {
      if ((await readFile(path, 'utf8')).includes('browser-window-focus')) mentioners.push(path)
    }

    expect(mentioners.length).toBeGreaterThan(1)
    expect('// `browser-window-focus`/`-blur` fire per window'.match(FOCUS_SUBSCRIPTION)).toBeNull()
    expect("app.on('browser-window-focus', () => undefined)".match(FOCUS_SUBSCRIPTION)).not.toBeNull()
    expect('app.once(\n  "browser-window-focus", listener)'.match(FOCUS_SUBSCRIPTION)).not.toBeNull()
  })
})
