import { test, expect, type Locator, type Page } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { fizzyCardListCommand } from '../src/shared/fizzyCard.ts'
import { ISSUE_LIST_LIMIT, issuesCommand } from '../src/shared/githubIssue.ts'
import { launchApp, workspaceRow } from './launchApp.ts'

/**
 * The phase's acceptance proof, part 3: a real pane against the real `gh` and `fizzy`. Parts 1 and 2
 * are unit tests — the one-spawn-site check and the reader's remote prefix — because neither needs a
 * network. This one does, so it is read-only — list commands only, nothing that creates or edits — and
 * opt-in: it runs only with `STEWARDX_E2E_LIVE=1`, never in the default suite, `ci` or pre-push. The
 * Cards spec reads only the board named by `STEWARDX_E2E_FIZZY_BOARD`.
 *
 * The workspace is a fresh `git init` whose origin is `atom/atom`, never a clone of this repository:
 * `gh` resolves the repo from the remote, so no history is needed, and this repository has no open
 * issues to compare. `atom/atom` is archived, so its open issues are frozen — the pane's list and
 * the spec's own list cannot drift apart between the two reads — and there are more of them than the
 * cap, so the `100+` badge is proven too.
 */
const GITHUB_REMOTE = 'https://github.com/atom/atom.git'

/** Live specs read real accounts over the network, so they run only when asked for. */
const LIVE = process.env.STEWARDX_E2E_LIVE === '1'
const NOT_LIVE = 'live spec: set STEWARDX_E2E_LIVE=1 to run it against the real gh and fizzy'

/** A Fizzy board id as the server issues them. Anything else never reaches a shell. */
const BOARD_ID = /^[A-Za-z0-9_-]+$/

/**
 * The same login-interactive shell the runner spawns, in the same directory, so the spec's answer
 * comes from the user's own `gh`/`fizzy` configuration exactly as the app's does. Only constant
 * command lines and a pattern-checked board id reach it. Nothing it prints is echoed: stderr is
 * dropped, and a failure reports only the exit status.
 */
function runInLoginShell(commandLine: string, cwd: string): { status: number | null; stdout: string } {
  const result = spawnSync(process.env.SHELL ?? '/bin/zsh', ['-l', '-i', '-c', commandLine], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 60_000,
  })
  return { status: result.status, stdout: result.stdout ?? '' }
}

/**
 * An interactive shell may print terminal escapes before the tool's JSON; the JSON starts at `open`.
 * A parse error is rethrown without its message, which can quote the output it choked on.
 */
function jsonFrom(stdout: string, open: '[' | '{'): unknown {
  // Every CSI escape starts with `ESC[`, which would otherwise be taken for the start of a JSON array.
  const text = stdout.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  const start = text.indexOf(open)
  if (start < 0) throw new Error('The command printed no JSON')
  try {
    return JSON.parse(text.slice(start))
  } catch {
    throw new Error('The command printed JSON that does not parse')
  }
}

function gitInit(path: string, remote: string | null): void {
  mkdirSync(path, { recursive: true })
  const git = (...args: string[]): void => {
    execFileSync('/usr/bin/git', args, { cwd: path, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } })
  }
  git('init', '-b', 'main')
  if (remote !== null) git('remote', 'add', 'origin', remote)
}

function listPane(window: Page, title: string): Locator {
  return window.locator('.remote-list').filter({ has: window.locator('.remote-list__title', { hasText: title }) })
}

/** Each row's `#<number> <title>`, split so numbers can be printed on a mismatch and titles never are. */
async function paneRows(pane: Locator): Promise<Array<{ number: number | null; title: string }>> {
  const texts = await pane.locator('.remote-list-row__title').evaluateAll((elements) => elements.map((element) => element.textContent ?? ''))
  return texts.map((text) => {
    const match = /^#(\d+) ([\s\S]*)$/.exec(text)
    return match === null ? { number: null, title: text } : { number: Number(match[1]), title: match[2]! }
  })
}

async function expectSameRows(pane: Locator, expected: ReadonlyArray<{ number: number; title: string }>): Promise<void> {
  const actual = await paneRows(pane)
  expect(actual.map((row) => row.number)).toEqual(expected.map((item) => item.number))
  const titlesMatch = actual.map((row) => row.title).join('\0') === expected.map((item) => item.title).join('\0')
  expect(titlesMatch, 'row titles differ from the CLI (titles not printed)').toBe(true)
}

/** Every setting a list-pane fixture turns off: no auto-pull against a real remote, no second list. */
const QUIET = { autoPullOnActivate: false, pullRequestsFilter: 'none' }

test('the Issues pane shows the same open issues the real gh lists for the repository', async ({}, testInfo) => {
  test.skip(!LIVE, NOT_LIVE)
  const path = testInfo.outputPath('github-repo')
  gitInit(path, GITHUB_REMOTE)
  const auth = runInLoginShell('command -v gh >/dev/null && gh auth status --hostname github.com >/dev/null', path)
  test.skip(auth.status !== 0, 'gh is not installed or not authenticated to github.com in the login shell')

  const listed = runInLoginShell(issuesCommand(), path)
  expect(listed.status, 'gh issue list failed').toBe(0)
  const expected = jsonFrom(listed.stdout, '[') as Array<{ number: number; title: string }>
  expect(expected.length, 'gh listed no open issues, so a match would prove nothing').toBeGreaterThan(0)

  const { window, close } = await launchApp({
    extraWorkspaces: [{ id: 'acceptance-gh', name: 'acceptance-github', path, settings: { ...QUIET, issueSource: 'github' } }],
  })
  try {
    await workspaceRow(window, 'acceptance-github').click()
    const pane = listPane(window, 'Issues')
    await expect(pane.locator('.remote-list-row').first()).toBeVisible({ timeout: 60_000 })
    await expectSameRows(pane, expected)
    await expect(pane.locator('.remote-list__count')).toHaveText(
      expected.length >= ISSUE_LIST_LIMIT ? `${ISSUE_LIST_LIMIT}+` : String(expected.length),
    )
  } finally {
    await close()
  }
})

test('the Cards pane shows the same open cards the real fizzy lists for a board', async ({}, testInfo) => {
  test.skip(!LIVE, NOT_LIVE)
  const boardID = process.env.STEWARDX_E2E_FIZZY_BOARD ?? ''
  test.skip(boardID === '', 'set STEWARDX_E2E_FIZZY_BOARD to the id of a Fizzy board with an open card')
  test.skip(!BOARD_ID.test(boardID), 'STEWARDX_E2E_FIZZY_BOARD is not a board id (letters, digits, - and _ only)')

  const path = testInfo.outputPath('fizzy-folder')
  gitInit(path, null)
  const installed = runInLoginShell('command -v fizzy >/dev/null', path)
  test.skip(installed.status !== 0, 'fizzy is not installed in the login shell')
  const auth = runInLoginShell('fizzy auth status', path)
  expect(auth.status, 'fizzy auth status failed').toBe(0)
  const status = jsonFrom(auth.stdout, '{') as { data?: { authenticated?: unknown } }
  test.skip(status.data?.authenticated !== true, 'fizzy is not authenticated in the login shell')

  const listed = runInLoginShell(fizzyCardListCommand(boardID), path)
  expect(listed.status, 'fizzy card list failed').toBe(0)
  const envelope = jsonFrom(listed.stdout, '{') as { success?: unknown; data?: Array<{ number: number; title: string; closed: boolean }> }
  expect(envelope.success, 'fizzy card list reported a failure').toBe(true)
  const expected = (envelope.data ?? []).filter((card) => !card.closed)
  expect(expected.length, 'the board has no open card, so a match would prove nothing').toBeGreaterThan(0)

  const { window, close } = await launchApp({
    extraWorkspaces: [
      { id: 'acceptance-fizzy', name: 'acceptance-fizzy', path, settings: { ...QUIET, issueSource: 'fizzy', fizzyBoardID: boardID } },
    ],
  })
  try {
    await workspaceRow(window, 'acceptance-fizzy').click()
    const pane = listPane(window, 'Cards')
    await expect(pane.locator('.remote-list-row').first()).toBeVisible({ timeout: 60_000 })
    await expectSameRows(pane, expected)
  } finally {
    await close()
  }
})
