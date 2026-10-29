import { test, expect, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clickMenuItem,
  FOLD_HEAD_TEXT,
  FOLD_WORKTREE_TEXT,
  GIT_WORKSPACE_ID,
  launchApp,
  workspaceRow,
  type FixtureWorkspace,
  type LaunchedApp,
} from './launchApp.ts'

/** The fixture's one git repository (`buildGitRepository`). */
const WORKSPACE = { id: GIT_WORKSPACE_ID, name: 'scratch' }

function repoPath(workspaces: readonly FixtureWorkspace[], name: string): string {
  const found = workspaces.find((workspace) => workspace.id === WORKSPACE.id)
  if (found === undefined) throw new Error(`The fixture no longer has a workspace ${WORKSPACE.id}`)
  return join(found.path, name)
}

/**
 * The changed-files pane, read as text: a section header per section and an indented
 * `<badge> <name>` per row, in the order they are drawn. Read as one structure rather than as
 * separate per-row locators so a row in the wrong section, in the wrong order, or missing
 * altogether fails just as loudly as a wrong badge letter.
 */
async function paneRows(window: Page): Promise<readonly string[]> {
  return await window.evaluate(() => {
    const lines: string[] = []
    for (const section of document.querySelectorAll('.changed-files-section')) {
      lines.push(section.querySelector('.changed-files-section__header span')?.textContent ?? '')
      for (const row of section.querySelectorAll('.changed-file-row')) {
        const badge = row.querySelector('.changed-file-row__badge')?.textContent ?? ''
        const name = row.querySelector('.changed-file-row__name')?.textContent ?? ''
        lines.push(`  ${badge} ${name}`)
      }
    }
    return lines
  })
}

function changedFileRow(window: Page, path: string, staged: boolean): Locator {
  return window.locator(`.changed-file-row[data-path="${path}"][data-side="${staged ? 'staged' : 'unstaged'}"]`)
}

/**
 * One side of the diff editor, joined in visual order with Monaco's rendered spaces normalised.
 * Lines inside a view zone are dropped: the modified side hosts the deleted-line widget, whose
 * `.view-line`s are the *original* text drawn into the right-hand editor's DOM.
 */
async function sideText(window: Page, side: 'original' | 'modified'): Promise<string> {
  return await window.evaluate((which) => {
    const lines = [...document.querySelectorAll(`.diff-editor-pane .editor.${which} .view-line`)].filter(
      (line) => line.closest('.view-zones') === null,
    )
    return lines
      .map((line) => ({ top: Number.parseFloat(getComputedStyle(line).top), text: line.textContent ?? '' }))
      .sort((left, right) => left.top - right.top)
      .map((line) => line.text)
      .join('\n')
      .replaceAll('\u00a0', ' ')
  }, side)
}

function tabPaths(window: Page): Promise<readonly string[]> {
  return window
    .locator('.tab')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-path') ?? ''))
}

/** Selects the git workspace and waits for its changed-files pane to have read status once. */
async function openRepo(app: LaunchedApp): Promise<void> {
  await workspaceRow(app.window, WORKSPACE.name).click()
  await expect(app.window.locator('.changed-files')).toBeVisible()
  await expect(app.window.locator('.changed-file-row')).toHaveCount(3)
  await expect(app.window.locator('.commit-history .changed-files-section__header span').first()).toHaveText(
    'Commit history (1)',
  )
}

test('the pane lists the staged, unstaged and untracked changes under the right sections', async () => {
  const app = await launchApp()
  try {
    await openRepo(app)
    expect(await paneRows(app.window)).toEqual([
      'Staged (1)',
      '  M staged.txt',
      'Unstaged (2)',
      '  M fold.js',
      '  ? fresh.txt',
      'Commit history (1)',
    ])
    // The branch header, on the repository the rows above came from.
    await expect(app.window.locator('.changed-files-branch__name')).toHaveText('main')
  } finally {
    await app.close()
  }
})

/**
 * A diff is a tab keyed by a url, not a second mode of the file tab. The file is
 * pinned open first so the diff cannot merely have taken over the preview slot — both tabs have to
 * be on screen at once, under two different keys.
 */
test('clicking a changed row opens a diff tab beside, not instead of, the file’s own tab', async () => {
  const app = await launchApp()
  const { window } = app
  try {
    await openRepo(app)
    const source = repoPath(app.workspaces, 'fold.js')

    await window.locator(`.file-row[data-path="${source}"] .file-row__main`).dblclick()
    expect(await tabPaths(window)).toEqual([source])

    await changedFileRow(window, 'fold.js', false).click()
    const paths = await tabPaths(window)
    expect(paths).toEqual([source, 'stewardx-diff:unstaged:fold.js'])
    expect(paths[1], 'the diff tab is keyed by the file path, so it is the file tab').not.toBe(source)
  } finally {
    await app.close()
  }
})

/**
 * Two texts, not a patch — the thing that makes folding possible at all. Each side
 * carries markers the other has not got, so a diff drawn from one text twice cannot pass.
 */
test('the diff editor shows the committed text on the left and the working tree on the right', async () => {
  const app = await launchApp()
  const { window } = app
  try {
    await openRepo(app)
    await changedFileRow(window, 'fold.js', false).click()
    await expect(window.locator('.diff-editor-pane .monaco-diff-editor')).toBeVisible()

    await expect
      .poll(() => sideText(window, 'original'), { message: 'the original side never drew the committed text' })
      .toBe(FOLD_HEAD_TEXT)
    expect(await sideText(window, 'modified')).toBe(FOLD_WORKTREE_TEXT)

    // Both sides are drawn, and neither is showing the other's text.
    expect(await sideText(window, 'original')).not.toContain('WORKTREE-GAMMA')
    expect(await sideText(window, 'modified')).not.toContain('HEAD-ALPHA')
  } finally {
    await app.close()
  }
})

/**
 * The fold control in the gutter of a real window — the only place folding in the diff pane can
 * actually be settled.
 */
test('the fold control appears in the diff gutter and collapses the function body', async () => {
  const app = await launchApp()
  const { window } = app
  try {
    await openRepo(app)
    await changedFileRow(window, 'fold.js', false).click()
    await expect(window.locator('.diff-editor-pane .monaco-diff-editor')).toBeVisible()
    await expect.poll(() => sideText(window, 'modified')).toBe(FOLD_WORKTREE_TEXT)

    // Exactly one foldable line on this side: the function header. A control drawn on the body
    // lines too would mean the count, not the gutter, is what the click below found.
    const control = window.locator('.diff-editor-pane .editor.modified .codicon-folding-expanded')
    await expect(control, 'no fold control was drawn for the function').toHaveCount(1)

    const opener = window
      .locator('.diff-editor-pane .editor.modified .view-line')
      .filter({ hasText: 'function outer' })
    const line = await opener.boundingBox()
    const gutter = await control.boundingBox()
    if (line === null || gutter === null) throw new Error('the fold control or its line has no box')
    expect(gutter.width, 'the fold control is drawn with no width').toBeGreaterThan(0)
    // In the gutter of *that* region, not of some other line: the control's row is the header's row.
    expect(gutter.y + gutter.height / 2).toBeGreaterThan(line.y)
    expect(gutter.y + gutter.height / 2).toBeLessThan(line.y + line.height)

    // `showFoldingControls` is Monaco's default, `mouseover`: the icon is in the margin all along at
    // zero opacity and *appears* when the pointer enters the gutter. Both halves are asserted, since
    // a control that never becomes opaque is one no reader can find.
    const opacity = (): Promise<string> => control.evaluate((element) => getComputedStyle(element).opacity)
    expect(await opacity(), 'the fold control was already visible before the gutter was hovered').toBe('0')
    await control.hover()
    await expect.poll(opacity, { message: 'hovering the gutter never revealed the fold control' }).toBe('1')

    await control.click()
    await expect
      .poll(() => sideText(window, 'modified'), { message: 'clicking the fold control never collapsed the body' })
      .not.toContain('WORKTREE-ALPHA')
    const folded = await sideText(window, 'modified')
    expect(folded, 'a body line survived the fold').not.toContain('WORKTREE-BETA')
    expect(folded, 'a body line survived the fold').not.toContain('WORKTREE-GAMMA')
    // Collapsed, not emptied: the header is still drawn, now carrying the collapsed marker.
    expect(folded).toContain('function outer')
    await expect(window.locator('.diff-editor-pane .editor.modified .codicon-folding-collapsed')).toHaveCount(1)

    // View ▸ Word Wrap calls `updateOptions` on the diff editor, and that is exactly what re-runs
    // Monaco's `folding: false` adjustment — so this leg is what the re-application in
    // `setWordWrap` is for. Turning folding off and on again drops the fold *state*: the region is
    // open once more, which is why the live control is asserted by its expanded class. A stale
    // collapsed marker left behind by a diff editor that lost folding does not carry that class.
    await clickMenuItem(app.app, ['View', 'Word Wrap'])
    await expect(control, 'the fold control did not survive View ▸ Word Wrap').toHaveCount(1)
    expect(await sideText(window, 'modified'), 'the body did not come back when folding was re-applied').toContain(
      'WORKTREE-GAMMA',
    )
  } finally {
    await app.close()
  }
})

test('Stage on a row’s context menu moves it from Unstaged to Staged', async () => {
  const app = await launchApp()
  const { window } = app
  try {
    await openRepo(app)
    await expect(changedFileRow(window, 'fresh.txt', true)).toHaveCount(0)

    await changedFileRow(window, 'fresh.txt', false).click({ button: 'right' })
    const menu = window.locator('.file-tree-menu__item')
    await expect(menu.filter({ hasText: 'Stage' })).toHaveCount(1)
    await menu.filter({ hasText: 'Stage' }).click()

    // Waited for by the row's own arrival on the staged side, not by polling the whole pane for the
    // list below: that list's *first* sample is the pane as it stands before the write lands, so a
    // poll would go green against a Stage that did nothing at all.
    await expect(changedFileRow(window, 'fresh.txt', true), 'the row never arrived in Staged').toHaveCount(1)
    await expect(changedFileRow(window, 'fresh.txt', false), 'the row is in both sections').toHaveCount(0)
    // Untracked before, added after: staging is what turns `?` into `A`.
    expect(await paneRows(window)).toEqual([
      'Staged (2)',
      '  A fresh.txt',
      '  M staged.txt',
      'Unstaged (1)',
      '  M fold.js',
      'Commit history (1)',
    ])
  } finally {
    await app.close()
  }
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } },
  ).trim()
}

test('the Commits section marks the unpushed commit and opens a commit file’s diff', async () => {
  const app = await launchApp()
  const { window } = app
  const originDir = mkdtempSync(join(tmpdir(), 'stewardx-origin-'))
  try {
    await openRepo(app)
    const repo = repoPath(app.workspaces, '')
    git(originDir, 'init', '--bare', '--initial-branch=main')
    git(repo, 'remote', 'add', 'origin', originDir)
    git(repo, 'push', '-u', 'origin', 'main')
    git(repo, 'add', 'fold.js')
    git(repo, 'commit', '-m', 'Unpushed change', '--', 'fold.js')
    const short = git(repo, 'rev-parse', '--short', 'HEAD')

    const header = window.locator('.changed-files-section.commit-history .changed-files-section__header span').first()
    await expect(header, 'the Commits header never reached 2').toHaveText('Commit history (2)')

    const unpushed = window.locator('.commit-row', { hasText: 'Unpushed change' })
    const base = window.locator('.commit-row', { hasText: 'base' })
    await expect(unpushed.locator('.commit-row__dot')).toHaveClass(/commit-row__dot--unpushed/)
    await expect(base.locator('.commit-row__dot')).not.toHaveClass(/commit-row__dot--unpushed/)
    await expect(base.locator('.commit-row__tag')).toHaveText('origin/main')

    await unpushed.click()
    await window.locator('.changed-file-row[data-side="commit"][data-path="fold.js"]').click()
    await expect(window.locator('.tab__title', { hasText: `fold.js (${short})` })).toHaveCount(1)
    await expect.poll(() => sideText(window, 'original')).toBe(FOLD_HEAD_TEXT)
    expect(await sideText(window, 'modified')).toBe(FOLD_WORKTREE_TEXT)
  } finally {
    await app.close()
    rmSync(originDir, { recursive: true, force: true })
  }
})

/**
 * A commit in a linked worktree writes only under its parent's `.git`, outside the worktree's own
 * root. The file is staged before the launch and only committed after, so nothing under the
 * worktree changes at all and the pane can learn of the commit from nowhere but the repo's watcher.
 */
test('committing in a linked worktree adds the commit to the Commits section while the pane is open', async () => {
  const outer = realpathSync(mkdtempSync(join(tmpdir(), 'stewardx-e2e-worktree-')))
  const repo = join(outer, 'repo')
  const worktree = join(outer, 'repo-feature')
  const run = (cwd: string, ...args: string[]): void => {
    execFileSync('/usr/bin/git', ['-c', 'user.name=StewardX Fixture', '-c', 'user.email=fixture@stewardx.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      stdio: 'ignore',
    })
  }
  execFileSync('/bin/mkdir', [repo])
  run(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'base.txt'), 'base\n')
  run(repo, 'add', '-A')
  run(repo, 'commit', '-q', '-m', 'base')
  run(repo, 'worktree', 'add', '-q', '-b', 'feature', worktree)
  writeFileSync(join(worktree, 'shipped.txt'), 'shipped\n')
  run(worktree, 'add', 'shipped.txt')

  const app = await launchApp({
    extraWorkspaces: [
      { id: 'wt-repo', name: 'wt-repo', path: repo },
      { id: 'wt-feature', name: 'wt-feature', path: worktree, settings: { parentID: 'wt-repo' } },
    ],
  })
  const { window } = app
  try {
    await window.locator('.sidebar-row--worktree[title="feature"]').click()
    const header = window.locator('.changed-files-section.commit-history .changed-files-section__header span').first()
    await expect(header, 'the Commits header never reached 1').toHaveText('Commit history (1)')

    run(worktree, 'commit', '-q', '-m', 'ship')

    await expect(header, 'the worktree pane never saw the commit').toHaveText('Commit history (2)', { timeout: 10_000 })
    await expect(window.locator('.commit-row', { hasText: 'ship' })).toHaveCount(1)
  } finally {
    await app.close()
    rmSync(outer, { recursive: true, force: true })
  }
})
