import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activityLog } from '../../src/main/activityLog.ts'
import { deleteLinearKey, linearKeyStatus, saveLinearKey } from '../../src/main/linearKeyStore.ts'
import { lookUpLinearIssue } from '../../src/main/linearLookup.ts'
import { fakeSafeStorage } from '../helpers/fakeSafeStorage.ts'

/**
 * P7-R6, gate 2 — drives a real store and a real lookup with a known key, and asserts the key shows up
 * in no console or stdout/stderr call, no activity log entry, no returned result, no thrown error and
 * no file on disk.
 *
 * Checked by mutation: making `readLinearIssue`'s transport-failure branch return the caught error's
 * message turned the thrown-error case red.
 */

vi.mock('electron', () => ({ safeStorage: {} }))

const KEY = 'lin_api_LEAKCANARY_7f3e9a'

let directory: string
const spies: Array<{ name: string; spy: { mock: { calls: unknown[][] } } }> = []

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'stewardx-linear-leak-'))
  activityLog.removeAll()
  for (const name of Object.keys(console) as Array<keyof Console>) {
    if (typeof console[name] === 'function') spies.push({ name: `console.${name}`, spy: vi.spyOn(console, name as 'log').mockImplementation(() => {}) })
  }
  spies.push({ name: 'process.stdout.write', spy: vi.spyOn(process.stdout, 'write') })
  spies.push({ name: 'process.stderr.write', spy: vi.spyOn(process.stderr, 'write') })
})

afterEach(async () => {
  vi.restoreAllMocks()
  spies.length = 0
  await rm(directory, { recursive: true, force: true })
})

function stringify(value: unknown): string {
  if (typeof value === 'string') return value
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
  if (value instanceof Error) return `${value.name} ${value.message} ${value.stack ?? ''}`
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

async function filesUnder(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true })
  const nested = await Promise.all(entries.map((entry) => (entry.isDirectory() ? filesUnder(join(path, entry.name)) : [join(path, entry.name)])))
  return nested.flat()
}

/** Runs `drive`, then asserts the key reached none of the places it must never reach. */
async function expectNoLeak(drive: () => Promise<unknown[]>): Promise<unknown[]> {
  let results: unknown[] = []
  let thrown: unknown = null
  try {
    results = await drive()
  } catch (error) {
    thrown = error
  }
  expect(stringify(thrown)).not.toContain(KEY)
  expect(thrown).toBeNull()

  for (const result of results) expect(JSON.stringify(result) ?? '').not.toContain(KEY)

  for (const { name, spy } of spies) {
    for (const call of spy.mock.calls) expect(call.map(stringify).join(' '), name).not.toContain(KEY)
  }

  for (const key of activityLog.recordedDirectories()) {
    expect(JSON.stringify(activityLog.entries(key))).not.toContain(KEY)
  }

  for (const file of await filesUnder(directory)) {
    expect((await readFile(file)).includes(KEY), file).toBe(false)
  }
  return results
}

function response(body: unknown): Response {
  return { status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) } as unknown as Response
}

const ISSUE = {
  identifier: 'ENG-42',
  number: 42,
  title: 'Leak check',
  url: 'https://linear.app/acme/issue/ENG-42',
  branchName: 'adi/eng-42-leak-check',
  state: { type: 'started' },
}

const outcomes: Array<[string, () => Promise<Response>, string]> = [
  ['an issue', async () => response({ data: { issue: ISSUE } }), 'ok'],
  ['not found', async () => response({ data: { issue: null } }), 'notFound'],
  ['an API error', async () => response({ errors: [{ message: 'Authentication required, not authenticated' }] }), 'apiError'],
  ['a malformed body', async () => response('<html>502</html>'), 'unavailable'],
  [
    'a fetch that throws with the key in its message',
    async () => {
      throw new Error(`request with Authorization ${KEY} failed`)
    },
    'unavailable',
  ],
  [
    'a timeout',
    async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    },
    'unavailable',
  ],
]

describe('the Linear key does not leak (P7-R6)', () => {
  it.each(outcomes)('keeps the key out of every record when the lookup gets %s', async (_label, respond, status) => {
    const encryption = fakeSafeStorage()
    const fetchFn = vi.fn((_input: string | URL | Request, _init?: RequestInit) => respond())

    const results = await expectNoLeak(async () => [
      await saveLinearKey(KEY, { encryption, directory }),
      await linearKeyStatus({ encryption, directory }),
      await lookUpLinearIssue('ENG-42', { encryption, directory, fetchFn }),
    ])

    expect(results[0]).toBe(true)
    expect((results[2] as { status: string }).status).toBe(status)
    // The key really went out, so the absence above is not an absence of the key altogether.
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect((fetchFn.mock.calls[0]![1]!.headers as Record<string, string>)['Authorization']).toBe(KEY)
  })

  it('keeps the key out of every record when encryption is not available, and on delete', async () => {
    const results = await expectNoLeak(async () => [
      await saveLinearKey(KEY, { encryption: fakeSafeStorage('fake-enc:', false), directory }),
      await saveLinearKey(KEY, { encryption: fakeSafeStorage(), directory }),
      await deleteLinearKey({ encryption: fakeSafeStorage(), directory }),
      await linearKeyStatus({ encryption: fakeSafeStorage(), directory }),
    ])
    expect(results).toEqual([false, true, true, 'notConfigured'])
  })

  it('would see the key if it reached any of those places', async () => {
    await expect(expectNoLeak(async () => [{ message: KEY }])).rejects.toThrow()
    await expect(
      expectNoLeak(async () => {
        console.info(`key=${KEY}`)
        return []
      }),
    ).rejects.toThrow()
    await expect(
      expectNoLeak(async () => {
        await writeFile(join(directory, 'plain'), KEY)
        return []
      }),
    ).rejects.toThrow()
    await rm(join(directory, 'plain'))
    await expect(
      expectNoLeak(async () => {
        activityLog.record({ id: 'x', startedAt: 0, durationMs: 0, command: `curl -H ${KEY}`, outcome: { type: 'exited', code: 0 }, output: '', repeats: 1 }, directory)
        return []
      }),
    ).rejects.toThrow()
  })
})
