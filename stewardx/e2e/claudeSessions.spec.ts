import { test, expect, type Page } from '@playwright/test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CLAUDE_SHIM_MARKER,
  GIT_WORKSPACE_ID,
  expectPaneTextUnwrapped,
  launchApp,
  unwrappedPaneText,
  workspaceRow,
} from './launchApp.ts'

/** billing-worker, the non-git parent no other spec drives (`launchApp.ts`'s FIXTURE). */
const PARENT_ID = 'beta2'

const UUID_SOURCE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const UUID = new RegExp(`^${UUID_SOURCE}$`)
const SESSION_ID_FLAG = new RegExp(`--(?:resume|session-id) '(${UUID_SOURCE})'`)

interface WorkspaceRecord {
  id: string
  parentID: string | null
}

/** StewardX's own workspaces.json under `configDir` — never Steward's directory. */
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
 * Waits for the claude pane's content to move past `previousText` — the state a prior selection
 * left behind — to a new, non-blank line containing the literal word `claude`. A plain wait for
 * `claude` to appear is not enough right after switching workspaces: the still-visible previous
 * pane already contains that word too, so the wait can resolve before the switch has actually
 * landed, on the old pane's content, an instant before the DOM clears for the new one.
 *
 * This is deliberately the *only* readiness signal every check below relies on — never the shim
 * marker itself, which is *output* the command produces rather than *input* the pane echoes.
 * Decoupling the two matters for M4: the mutation that breaks the shim must only redden the
 * dedicated marker assertion, not every assertion that happens to read the claude pane afterwards.
 */
async function waitForPaneSwitch(window: Page, previousText: string): Promise<string> {
  const deadline = Date.now() + 20_000
  for (;;) {
    const text = await unwrappedPaneText(window, 'claude')
    if (text !== previousText && text.includes('claude')) return text
    if (Date.now() > deadline) throw new Error("claude pane never switched to the newly selected workspace's command line")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('creating a plain worktree pins its Claude pane to a session id different from its parent’s', async () => {
  const { window, configDir, close } = await launchApp({ claudeShim: true })
  try {
    const knownIDs = new Set(readWorkspaces(configDir).map((record) => record.id))

    // ---- 1. A git worktree gets no space at all. ----

    await workspaceRow(window, 'scratch').locator('.sidebar-add-worktree').click()
    const sheet = window.locator('.new-worktree-sheet__panel[aria-label="New Worktree"]')
    await expect(sheet).toBeVisible()
    await sheet.locator('.new-worktree-sheet__tab').filter({ hasText: 'Blank' }).click()
    await sheet.locator('.new-worktree-sheet__confirm').click()
    await expect(sheet).toBeHidden()

    const gitChild = await waitForChild(configDir, GIT_WORKSPACE_ID, knownIDs)
    knownIDs.add(gitChild.id)

    expect(
      existsSync(sidecarDir(configDir, gitChild.id)),
      'the git worktree got a claude-sessions sidecar directory of its own',
    ).toBe(false)

    // `addGitWorktree` selects the new child as part of creating it. Nothing was selected before
    // this point in the run, so there is no previous pane content to distinguish it from.
    const gitPaneText = await waitForPaneSwitch(window, '')
    expect(
      gitPaneText,
      'the git worktree’s claude pane line carries STEWARDX_SPACE_ID, but a git-backed worktree has a cwd of its own and needs no pinning',
    ).not.toContain('STEWARDX_SPACE_ID')

    // ---- 2 (data) / 3 (data). Creation registers both spaces, read off disk right away. ----

    await workspaceRow(window, 'billing-worker').locator('.sidebar-add-worktree').click()
    await expect(sheet).toBeVisible()
    await sheet.locator('.new-worktree-sheet__tab').filter({ hasText: 'Blank' }).click()
    await sheet.locator('.new-worktree-sheet__confirm').click()
    await expect(sheet).toBeHidden()

    const plainChild = await waitForChild(configDir, PARENT_ID, knownIDs)
    knownIDs.add(plainChild.id)

    // billing-worker's own row has not been clicked anywhere above — only its "+", which
    // stopPropagation keeps from selecting the row — so these reads are off disk, before its pane
    // has ever spawned. The pass/fail judgement on them is deferred to the end (see the note there);
    // what has to happen here, at this exact point in the script, is the read itself.
    const parentSessionAtCreation = readSidecar(configDir, PARENT_ID)
    const childSessionAtCreation = readSidecar(configDir, plainChild.id)

    // ---- 4. The acceptance criterion: each pane's own id, and the two session ids differing. ----

    // `addPlainWorktree` already selected the child as part of creating it.
    const childPaneText = await waitForPaneSwitch(window, gitPaneText)
    expect(childPaneText, "the child's pane line does not carry its own STEWARDX_SPACE_ID").toContain(
      `STEWARDX_SPACE_ID='${plainChild.id}'`,
    )
    // ---- 5 (child). The shim marker that guards this spec against launching the real `claude`. ----
    await expectPaneTextUnwrapped(window, 'claude', CLAUDE_SHIM_MARKER)

    await workspaceRow(window, 'billing-worker').click()
    const parentPaneText = await waitForPaneSwitch(window, childPaneText)
    expect(parentPaneText, "the parent's pane line does not carry its own STEWARDX_SPACE_ID").toContain(
      `STEWARDX_SPACE_ID='${PARENT_ID}'`,
    )
    // ---- 5 (parent). ----
    await expectPaneTextUnwrapped(window, 'claude', CLAUDE_SHIM_MARKER)

    const childPaneSessionID = extractSessionID(childPaneText)
    const parentPaneSessionID = extractSessionID(parentPaneText)
    expect(childPaneSessionID, "the child's pane line carries no --resume/--session-id id").not.toBeNull()
    expect(parentPaneSessionID, "the parent's pane line carries no --resume/--session-id id").not.toBeNull()
    expect(
      childPaneSessionID,
      'the plain worktree and its parent resolved the same session id',
    ).not.toBe(parentPaneSessionID)

    // ---- 2 (assert) / 3 (assert). Creation wrote each sidecar, holding the ids the panes used. ----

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
