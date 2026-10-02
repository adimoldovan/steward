import { test, expect, type Page } from '@playwright/test'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CLAUDE_SHIM_MARKER,
  GIT_WORKSPACE_ID,
  expectPaneTextUnwrapped,
  focusPane,
  launchApp,
  unwrappedPaneText,
  workspaceRow,
} from './launchApp.ts'

/** billing-worker (id `beta2`) — the non-git parent this spec creates a plain worktree of. */
const PARENT_ID = 'beta2'

const UUID_SOURCE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const UUID = new RegExp(`^${UUID_SOURCE}$`)
// A space or more, not exactly one: `unwrappedPaneText` strips each row's *trailing* spaces before
// joining rows with no separator, so a wrap that happens to land on the space between the flag and
// its quoted value deletes that space. Where the wrap falls depends on the run's `mkdtemp` path
// length, so a pattern requiring exactly one space is green by luck, not by proof. This still can't
// match `STEWARDX_SPACE_ID='<uuid>'` — that value has no `--resume`/`--session-id` prefix before it.
const SESSION_ID_FLAG = new RegExp(`--(?:resume|session-id) *'(${UUID_SOURCE})'`)

interface WorkspaceRecord {
  id: string
  parentID: string | null
}

function readWorkspaces(configDir: string): readonly WorkspaceRecord[] {
  const text = readFileSync(join(configDir, 'workspaces.json'), 'utf8')
  return (JSON.parse(text) as { workspaces: WorkspaceRecord[] }).workspaces
}

/** Polls StewardX's own config for a newly written child of `parentID`, added by the create flow. */
async function waitForChild(
  configDir: string,
  parentID: string,
  knownIDs: ReadonlySet<string>,
): Promise<WorkspaceRecord> {
  const deadline = Date.now() + 20_000
  for (;;) {
    const found = readWorkspaces(configDir).find((record) => record.parentID === parentID && !knownIDs.has(record.id))
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`No new child of ${parentID} appeared in workspaces.json`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

function sidecarDir(configDir: string, workspaceID: string): string {
  return join(configDir, 'claude-sessions', workspaceID)
}

function readSidecar(configDir: string, workspaceID: string): string | null {
  try {
    return readFileSync(join(sidecarDir(configDir, workspaceID), 'live-session'), 'utf8').trim()
  } catch {
    return null
  }
}

/** The `--resume`/`--session-id` value a claude pane's command line carries, read straight off the
 *  pane rather than assumed from a sidecar — the only way "the two ids differ" stays a real check
 *  of what the pane resolved to, rather than of our own path guess for where a sidecar lives. */
function extractSessionID(paneText: string): string | null {
  return SESSION_ID_FLAG.exec(paneText)?.[1] ?? null
}

/**
 * Waits for the claude pane to show a command line carrying `needle` and, when `requireSessionID`
 * is true, a `--resume`/`--session-id` flag too — both required before the text is trustworthy
 * enough to capture and return.
 *
 * `needle` has to be something only the *target* pane can satisfy, such as this workspace's own
 * `STEWARDX_SPACE_ID='<id>'`. A weaker gate — "the text changed", or "the text contains the literal
 * word `claude`" — is not enough: the previously selected pane keeps producing output after this
 * function's caller has already moved past it (the shim marker, in particular, lands after the
 * caller reads the pane and moves on), so the *old* pane's still-growing text can satisfy a weak
 * gate an instant before the switch to the new pane actually lands, handing back the wrong pane's
 * content. `requireSessionID` closes the other half of that gap: `claude` appears near the front of
 * the line, well before the `--session-id`/`--resume` tail renders, so a needle match alone can
 * still return a half-rendered line.
 *
 * Deliberately the *only* readiness signal every check below relies on — never the shim marker
 * itself, which is *output* the command produces rather than *input* the pane echoes. A mutation
 * that stops the shim from loading must only redden the dedicated marker assertion, not every check
 * that happens to read the claude pane afterwards.
 */
async function waitForPaneReady(window: Page, needle: string, requireSessionID: boolean): Promise<string> {
  const deadline = Date.now() + 20_000
  for (;;) {
    const text = await unwrappedPaneText(window, 'claude')
    if (text.includes(needle) && (!requireSessionID || extractSessionID(text) !== null)) return text
    if (Date.now() > deadline) {
      throw new Error(`claude pane never showed ${needle}${requireSessionID ? ' with a --resume/--session-id flag' : ''}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('creating a plain worktree launches its Claude pane with a session id different from its parent’s', async () => {
  const { window, configDir, close } = await launchApp({ claudeShim: true })
  try {
    const knownIDs = new Set(readWorkspaces(configDir).map((record) => record.id))

    // A git worktree gets no Claude space at all.

    await workspaceRow(window, 'scratch').locator('.sidebar-add-worktree').click()
    const sheet = window.locator('.new-worktree-sheet__panel[aria-label="New Worktree"]')
    await expect(sheet).toBeVisible()
    // Only the selected tab's pane shows: an author `display` rule must not beat the `hidden` attribute.
    const panes = sheet.locator('.new-worktree-sheet__content > .new-worktree-sheet__tab-content')
    const promptPane = panes.filter({ has: window.locator('textarea') })
    await expect(promptPane).toBeVisible()
    await sheet.locator('.new-worktree-sheet__tab').filter({ hasText: 'Blank' }).click()
    await expect(promptPane).toBeHidden()
    await sheet.locator('.new-worktree-sheet__tab').filter({ hasText: 'Linear' }).click()
    await expect(panes.filter({ visible: true })).toHaveCount(1)
    await sheet.locator('.new-worktree-sheet__tab').filter({ hasText: 'Blank' }).click()
    await expect(panes.filter({ visible: true })).toHaveCount(1)
    await sheet.locator('.new-worktree-sheet__confirm').click()
    await expect(sheet).toBeHidden()

    const gitChild = await waitForChild(configDir, GIT_WORKSPACE_ID, knownIDs)
    knownIDs.add(gitChild.id)

    expect(
      existsSync(sidecarDir(configDir, gitChild.id)),
      'the git worktree got a claude-sessions sidecar directory of its own',
    ).toBe(false)

    // `addGitWorktree` selects the new child as part of creating it — the first `claude` the run
    // launches, so a plain `claude` gate is enough here: nothing was selected before this point, so
    // there is no stale pane it could mistakenly hand back. It also never carries a --resume/
    // --session-id flag at all (a git-backed worktree holds no space to resolve one from), so the
    // session-id requirement that guards the two pinned panes below does not apply to it.
    const gitPaneText = await waitForPaneReady(window, 'claude', false)
    expect(
      gitPaneText,
      'the git worktree’s claude pane line carries STEWARDX_SPACE_ID, but a git-backed worktree has a cwd of its own and needs no pinning',
    ).not.toContain('STEWARDX_SPACE_ID')
    // Guard the very first `claude` this run launches, not just the two selected later.
    await expectPaneTextUnwrapped(window, 'claude', CLAUDE_SHIM_MARKER)

    // Create the plain worktree. Its own and its parent's sidecars are read off disk right away,
    // before billing-worker's row is ever clicked — its "+" button's stopPropagation keeps the click
    // above from selecting it — so these two reads are proof of what creation wrote, not of what a
    // later spawn might separately register. The pass/fail judgement on them waits until after the
    // pane checks below: reading through the panes proves the claim using values the
    // panes actually resolved to, independent of these sidecar reads, so a defect in *where* a
    // sidecar lives cannot suppress evidence of a defect in *what session id a pane launches with*.

    await workspaceRow(window, 'billing-worker').locator('.sidebar-add-worktree').click()
    await expect(sheet).toBeVisible()
    await sheet.locator('.new-worktree-sheet__tab').filter({ hasText: 'Blank' }).click()
    await sheet.locator('.new-worktree-sheet__confirm').click()
    await expect(sheet).toBeHidden()

    const plainChild = await waitForChild(configDir, PARENT_ID, knownIDs)
    knownIDs.add(plainChild.id)

    const parentSessionAtCreation = readSidecar(configDir, PARENT_ID)
    const childSessionAtCreation = readSidecar(configDir, plainChild.id)

    // Each pane launches carrying its own STEWARDX_SPACE_ID and its own
    // session id, and the two session ids differ.

    // `addPlainWorktree` already selected the child as part of creating it.
    const childPaneText = await waitForPaneReady(window, `STEWARDX_SPACE_ID='${plainChild.id}'`, true)
    await expectPaneTextUnwrapped(window, 'claude', CLAUDE_SHIM_MARKER)

    await workspaceRow(window, 'billing-worker').click()
    const parentPaneText = await waitForPaneReady(window, `STEWARDX_SPACE_ID='${PARENT_ID}'`, true)
    await expectPaneTextUnwrapped(window, 'claude', CLAUDE_SHIM_MARKER)

    const childPaneSessionID = extractSessionID(childPaneText)
    const parentPaneSessionID = extractSessionID(parentPaneText)
    expect(childPaneSessionID, "the child's pane line carries no --resume/--session-id id").not.toBeNull()
    expect(parentPaneSessionID, "the parent's pane line carries no --resume/--session-id id").not.toBeNull()
    expect(
      childPaneSessionID,
      'the plain worktree and its parent resolved the same session id',
    ).not.toBe(parentPaneSessionID)

    // Creation wrote each sidecar, holding the ids the panes above actually used.

    expect(parentSessionAtCreation, `the parent's sidecar (${sidecarDir(configDir, PARENT_ID)}) was not written at creation`).not.toBeNull()
    expect(UUID.test(parentSessionAtCreation ?? ''), `the parent's sidecar holds ${String(parentSessionAtCreation)}, not a UUID`).toBe(true)
    expect(parentPaneSessionID, "the parent's pane line doesn't match its own sidecar").toBe(parentSessionAtCreation)

    expect(childSessionAtCreation, `the plain worktree's sidecar (${sidecarDir(configDir, plainChild.id)}) was never written`).not.toBeNull()
    expect(UUID.test(childSessionAtCreation ?? ''), `the child's sidecar holds ${String(childSessionAtCreation)}, not a UUID`).toBe(true)
    expect(childPaneSessionID, "the child's pane line doesn't match its own sidecar").toBe(childSessionAtCreation)
    expect(childSessionAtCreation, "the child's sidecar holds the same session id as the parent's").not.toBe(
      parentSessionAtCreation,
    )
  } finally {
    await close()
  }
})

test('a wrapped command marks a new worktree launched on the first keystroke, not on its first launch', async () => {
  const { window, configDir, close } = await launchApp({ claudeShim: true })
  try {
    // A stand-in for `sv`, beside the `claude` one: echoes what it was asked to run, then reads input.
    appendFileSync(
      join(dirname(configDir), 'zdotdir', '.zshenv'),
      `sv() { print -r -- "SV-WRAPPER:$*"; exec /bin/cat; }\n`,
      'utf8',
    )
    const configPath = join(configDir, 'workspaces.json')
    const file = JSON.parse(readFileSync(configPath, 'utf8')) as { workspaces: Array<Record<string, unknown>> }
    for (const record of file.workspaces) if (record.id === GIT_WORKSPACE_ID) record.claudeCommand = 'sv claude'
    writeFileSync(configPath, JSON.stringify(file, null, 2), 'utf8')
    const knownIDs = new Set(readWorkspaces(configDir).map((record) => record.id))

    await workspaceRow(window, 'scratch').locator('.sidebar-add-worktree').click()
    const sheet = window.locator('.new-worktree-sheet__panel[aria-label="New Worktree"]')
    await sheet.locator('.new-worktree-sheet__tab').filter({ hasText: 'Blank' }).click()
    await sheet.locator('.new-worktree-sheet__confirm').click()
    await expect(sheet).toBeHidden()
    const child = await waitForChild(configDir, GIT_WORKSPACE_ID, knownIDs)

    // Creation selects the worktree, so its pane has launched — and nobody has said a word to it.
    await expectPaneTextUnwrapped(window, 'claude', 'SV-WRAPPER:claude')
    expect(await unwrappedPaneText(window, 'claude')).not.toContain('--continue')
    const marker = join(sidecarDir(configDir, child.id), 'launched')
    expect(existsSync(marker), 'a launch nobody typed into marked the worktree').toBe(false)

    await focusPane(window, 'claude')
    await window.keyboard.type('x')
    await expect.poll(() => existsSync(marker), { timeout: 10_000, message: 'a keystroke did not mark the launch' }).toBe(true)
  } finally {
    await close()
  }
})
