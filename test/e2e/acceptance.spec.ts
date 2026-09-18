import { test, expect, type Locator, type Page } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { ISSUE_LIST_LIMIT, issuesCommand } from '../../src/shared/githubIssue.ts'
import { launchApp, workspaceRow } from './launchApp.ts'

/**
 * The phase's acceptance proof, part 3: a real pane against the real `gh`. Parts 1 and 2 are unit
 * tests — the one-spawn-site check and the reader's remote prefix — because neither needs a network.
 * This one does, so it is read-only — a list command only, nothing that creates or edits — and
 * opt-in: it runs only with `STEWARDX_E2E_LIVE=1`, never in the default suite, `ci` or pre-push.
 * The Cards pane had a spec of the same shape. It is gone: it needed a board id with an open card,
 * so it failed on the id rather than on the pane, and the Fizzy reader shares the one runner this
 * spec already proves.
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
const NOT_LIVE = 'live spec: set STEWARDX_E2E_LIVE=1 to run it against the real gh'

/**
 * The same login-interactive shell the runner spawns, in the same directory, so the spec's answer
 * comes from the user's own `gh` configuration exactly as the app's does. Only constant command
 * lines reach it. Nothing it prints is echoed: stderr is dropped, and a failure reports only the
 * exit status.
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
