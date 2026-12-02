import { test, expect, type Locator, type Page } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { clickMenuItem, launchApp, narrowViewerToMinimum, workspaceRow, type FixtureWorkspace } from './launchApp.ts'

/** The fixture workspace every test here opens. Its directory starts empty, so it holds only seeds. */
const WORKSPACE = { id: 'alpha1', name: 'frontend' }

/**
 * Exactly 500 characters. The last one appears nowhere else in the file, so the rect measured
 * below is the rect of *that* character rather than of some earlier `x` — and a one-character
 * marker is one word wrap cannot split in half, which a longer one would be.
 */
const TAIL = 'Z'
const LONG_LINE = `${'x'.repeat(499)}${TAIL}`

/** Four lines: the two inner ones disappear when the block folds, and the braces match each other. */
const FOLD_FILE = ["function outer() {", "  const alpha = 'FOLD-ME-ALPHA'", "  const beta = 'FOLD-ME-BETA'", '}'].join('\n')

/** Writes the seed files into the workspace directory and hands back a path resolver. */
function seed(workspace: FixtureWorkspace, files: Readonly<Record<string, string>>): (name: string) => string {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(workspace.path, name), text, 'utf8')
  return (name) => join(workspace.path, name)
}

function fixtureWorkspace(workspaces: readonly FixtureWorkspace[]): FixtureWorkspace {
  const found = workspaces.find((workspace) => workspace.id === WORKSPACE.id)
  if (found === undefined) throw new Error(`The fixture no longer has a workspace ${WORKSPACE.id}`)
  return found
}

function fileRow(window: Page, path: string): Locator {
  return window.locator(`[role="treeitem"][data-path="${path}"]`)
}

/** The tree row's name, inside the click target that opens a file. */
function treeRow(window: Page, path: string): Locator {
  return fileRow(window, path).getByText(basename(path), { exact: true })
}

function tabs(window: Page): Locator {
  return window.getByRole('tablist', { name: 'Open files' }).getByRole('tab')
}

function dirtyDot(window: Page): Locator {
  return tabs(window).getByRole('img', { name: 'Unsaved changes' })
}

function viewLines(window: Page): Locator {
  return window.locator('.editor-pane .view-line')
}

/** What the editor is showing, joined in visual order and with Monaco's rendered spaces normalised. */
async function editorText(window: Page): Promise<string> {
  return await window.evaluate(() => {
    const lines = [...document.querySelectorAll('.editor-pane .view-line')]
    return lines
      .map((line) => ({ top: Number.parseFloat(getComputedStyle(line).top), text: line.textContent ?? '' }))
      .sort((left, right) => left.top - right.top)
      .map((line) => line.text)
      .join('\n')
      .replaceAll('\u00a0', ' ')
  })
}

interface TailMeasurement {
  /** The character measured, so a rect can never be attributed to the wrong one. */
  readonly text: string
  readonly charLeft: number
  readonly charRight: number
  readonly viewportLeft: number
  readonly viewportRight: number
}

/**
 * The screen rect of the final character of the line holding `needle`, beside the rect of the
 * editor's clipping frame. Monaco puts a whole line in the DOM whatever the scroll position, and
 * `.overflow-guard` is the element that hides the part hanging past the right edge — so a character
 * whose rect is outside that frame is a character the reader cannot see.
 */
async function measureTail(window: Page, needle: string): Promise<TailMeasurement> {
  const measured = await window.evaluate((text) => {
    const line = [...document.querySelectorAll('.editor-pane .view-line')].find((candidate) =>
      (candidate.textContent ?? '').includes(text),
    )
    if (line === undefined) return { ok: false as const, reason: `no rendered line holds ${text}` }
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
    let last: Text | null = null
    while (walker.nextNode() !== null) last = walker.currentNode as Text
    if (last === null || last.data.length === 0) return { ok: false as const, reason: 'the matching line has no text node' }
    const range = document.createRange()
    range.setStart(last, last.data.length - 1)
    range.setEnd(last, last.data.length)
    const char = range.getBoundingClientRect()
    const guard = document.querySelector('.editor-pane .overflow-guard')?.getBoundingClientRect()
    if (guard === undefined) return { ok: false as const, reason: 'no .overflow-guard element' }
    return {
      ok: true as const,
      text: last.data.slice(-1),
      charLeft: char.left,
      charRight: char.right,
      viewportLeft: guard.left,
      viewportRight: guard.right,
    }
  }, needle)
  if (!measured.ok) throw new Error(measured.reason)
  return measured
}

function tailIsVisible(measurement: TailMeasurement): boolean {
  return measurement.charLeft >= measurement.viewportLeft && measurement.charRight <= measurement.viewportRight
}

/** Opens the workspace and one of its files, and waits for the editor to be the thing on screen. */
async function openFile(window: Page, path: string): Promise<void> {
  await workspaceRow(window, WORKSPACE.name).click()
  await treeRow(window, path).click()
  await expect(window.locator('.editor-pane .monaco-editor')).toBeVisible()
}

/**
 * A long line has to scroll sideways to its last character: the tail must move as the reader
 * scrolls, not stay where it starts.
 */
test('a 500-character line scrolls sideways to its last character with word wrap off', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = seed(workspace, { 'long.txt': LONG_LINE })('long.txt')

  try {
    await openFile(window, path)
    // One line in the file, one line on screen: word wrap is off, which is what makes the tail
    // unreachable without a horizontal scroll.
    await expect(viewLines(window)).toHaveCount(1)

    const before = await measureTail(window, TAIL)
    expect(before.text).toBe(TAIL)
    expect(before.charLeft, 'the tail is already on screen, so scrolling to it would prove nothing').toBeGreaterThan(
      before.viewportRight,
    )

    // ⌘→ is Monaco's cursorEnd on macOS: the caret goes to column 501 and the editor scrolls to it.
    await viewLines(window).click()
    await window.keyboard.press('End')

    await expect
      .poll(async () => tailIsVisible(await measureTail(window, TAIL)), {
        message: 'the last character of the 500-character line never came into view',
      })
      .toBe(true)
    // The rect that moved is still the rect of the last character, not of something that replaced it.
    expect((await measureTail(window, TAIL)).text).toBe(TAIL)

    // Home is cursorLineStart, the mirror of the ⌘→ above: it puts the tail back out of view so the
    // drag below is not vacuous.
    await window.keyboard.press('Home')
    await expect
      .poll(async () => tailIsVisible(await measureTail(window, TAIL)), {
        message: 'Home did not scroll the tail back out of view',
      })
      .toBe(false)

    // The ⌘→ leg above proves the caret can reach the tail. This leg proves the horizontal
    // scrollbar itself exists and moves the viewport — dragging Monaco's own slider, not the caret.
    const slider = window.locator('.editor-pane .scrollbar.horizontal .slider')
    const box = await slider.boundingBox()
    if (box === null) throw new Error('no horizontal slider')
    await window.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await window.mouse.down()
    await window.mouse.move(box.x + 2000, box.y + box.height / 2, { steps: 10 })
    await window.mouse.up()

    await expect
      .poll(async () => tailIsVisible(await measureTail(window, TAIL)), {
        message: 'dragging the horizontal slider never brought the tail into view',
      })
      .toBe(true)
    expect((await measureTail(window, TAIL)).text).toBe(TAIL)
  } finally {
    await close()
  }
})

/**
 * View ▸ Word Wrap's live half — `EditorView.setWordWrap`, which nothing else drives: the harness
 * only ever reads the constructor's option, and the menu item has no accelerator to press.
 */
test('View ▸ Word Wrap wraps the open line where it stands, and unwraps it again', async () => {
  const { app, window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = seed(workspace, { 'long.txt': LONG_LINE })('long.txt')

  try {
    await openFile(window, path)
    await expect(viewLines(window)).toHaveCount(1)
    expect(tailIsVisible(await measureTail(window, TAIL))).toBe(false)

    expect(await clickMenuItem(app, ['View', 'Word Wrap']), 'the menu item did not tick').toBe(true)
    // One file line drawn as several visual ones, and its tail on screen with no scrolling at all.
    await expect
      .poll(() => viewLines(window).count(), { message: 'the long line never wrapped' })
      .toBeGreaterThan(1)
    expect(tailIsVisible(await measureTail(window, TAIL))).toBe(true)

    expect(await clickMenuItem(app, ['View', 'Word Wrap']), 'the menu item did not untick').toBe(false)
    await expect(viewLines(window)).toHaveCount(1)
    expect(tailIsVisible(await measureTail(window, TAIL))).toBe(false)
  } finally {
    await close()
  }
})

/**
 * Bracket-pair emphasis and folding, both of them pixels a hidden window cannot show:
 * `verify:monaco` cannot see the decoration at all, because Monaco skips the recomputation
 * unless the editor holds widget focus.
 */
test('the caret beside a brace highlights its match, and the block folds its lines away', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = seed(workspace, { 'fold.js': FOLD_FILE })('fold.js')

  try {
    await openFile(window, path)
    await expect(viewLines(window)).toHaveCount(4)
    const brackets = window.locator('.editor-pane .bracket-match')
    await expect(brackets, 'a match was already drawn before the caret was put beside a brace').toHaveCount(0)

    // The caret lands just after the `{` at the end of line 1, whose partner is the `}` on line 4.
    const opener = viewLines(window).filter({ hasText: 'function outer' })
    await opener.click()
    await window.keyboard.press('End')
    await expect(brackets, 'no matching-bracket decoration was drawn').toHaveCount(2)
    const widths = await brackets.evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect().width),
    )
    for (const width of widths) expect(width, 'a matching-bracket decoration was drawn with no width').toBeGreaterThan(0)

    // ⌥⌘[ is Monaco's Fold. The two indented lines go; the header and the closing brace stay.
    await window.keyboard.press(process.platform === 'darwin' ? 'Meta+Alt+BracketLeft' : 'Control+Shift+BracketLeft')
    await expect
      .poll(() => editorText(window), { message: 'the block never folded' })
      .not.toContain('FOLD-ME-ALPHA')
    expect(await editorText(window), 'the second folded line is still on screen').not.toContain('FOLD-ME-BETA')
    // Not an editor that emptied itself: the line the fold was applied to is still drawn, now with
    // the collapsed marker in its margin.
    expect(await editorText(window)).toContain('function outer')
    await expect(window.locator('.editor-pane .codicon-folding-collapsed')).toHaveCount(1)
  } finally {
    await close()
  }
})

/** `editor.api.js` carries no find contribution, so ⌘F did nothing until `monaco.ts` imported it. */
test('⌘F opens the find widget, and ⌥⌘F replaces every match', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = seed(workspace, { 'find.txt': 'old one\nold two\nkeep' })('find.txt')
  const widget = window.locator('.editor-pane .find-widget')

  try {
    await openFile(window, path)

    await viewLines(window).first().click()
    await window.keyboard.press('ControlOrMeta+F')
    await expect(widget).toHaveClass(/\bvisible\b/)
    await window.keyboard.press('Escape')
    await expect(widget).not.toHaveClass(/\bvisible\b/)

    await viewLines(window).first().click()
    await window.keyboard.press(process.platform === 'darwin' ? 'Meta+Alt+F' : 'Control+H')
    await expect(widget).toHaveClass(/\bvisible\b/)
    await window.keyboard.type('old')
    await widget.locator('.replace-part .input').click()
    await window.keyboard.type('new')
    await window.keyboard.press('ControlOrMeta+Alt+Enter')

    await expect
      .poll(() => editorText(window), { message: 'replace all never changed the text' })
      .toBe('new one\nnew two\nkeep')
    await expect(dirtyDot(window), 'the replace did not dirty the tab').toHaveCount(1)
  } finally {
    await close()
  }
})

/**
 * The preview slot. A single click occupies it, a double click pins, and the next single click
 * replaces the preview *in place* rather than appending a third tab.
 */
test('a click previews, a double click pins, and the preview slot is reused in place', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const file = seed(workspace, {
    'alpha.txt': 'alpha',
    'beta.txt': 'beta',
    'gamma.txt': 'gamma',
    'delta.txt': 'delta',
  })
  const openTabs = tabs(window)
  const openPaths = async (): Promise<readonly string[]> =>
    await openTabs.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-path') ?? ''))

  try {
    await workspaceRow(window, WORKSPACE.name).click()

    await treeRow(window, file('alpha.txt')).click()
    await expect(openTabs).toHaveCount(1)
    expect(await openPaths()).toEqual([file('alpha.txt')])
    await expect(openTabs.first()).toHaveClass(/tab--preview/)

    // Double click: the same open-then-promote sequence the tree's rows fire, so the file lands in
    // the preview slot and is pinned in place.
    await treeRow(window, file('beta.txt')).dblclick()
    await expect(openTabs).toHaveCount(1)
    expect(await openPaths()).toEqual([file('beta.txt')])
    await expect(openTabs.first(), 'the double-clicked tab is still a preview').not.toHaveClass(/tab--preview/)

    // With no preview slot left, a click has to open one — this is the append case, and it is what
    // makes the replacement below mean something.
    await treeRow(window, file('gamma.txt')).click()
    await expect(openTabs).toHaveCount(2)
    expect(await openPaths()).toEqual([file('beta.txt'), file('gamma.txt')])

    await treeRow(window, file('delta.txt')).click()
    await expect(openTabs, 'the preview was appended instead of reused').toHaveCount(2)
    // In place: delta took gamma's index, and did not go to the end behind the pinned tab.
    expect(await openPaths()).toEqual([file('beta.txt'), file('delta.txt')])
    await expect(openTabs.nth(1)).toHaveClass(/tab--preview/)
    await expect(openTabs.nth(0), 'the pinned tab lost its pin').not.toHaveClass(/tab--preview/)
  } finally {
    await close()
  }
})

test('Reveal in File Browser shows a hidden tree, opens the folders above the file and selects it', async () => {
  const { app, window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const outer = join(workspace.path, 'outer')
  const inner = join(outer, 'inner')
  mkdirSync(inner, { recursive: true })
  const leaf = seed(workspace, { 'outer/inner/leaf.txt': 'leaf' })('outer/inner/leaf.txt')
  const twisty = (path: string): Locator => fileRow(window, path).locator('[data-twisty="toggle"]')

  try {
    await workspaceRow(window, WORKSPACE.name).click()
    await twisty(outer).click()
    await twisty(inner).click()
    await treeRow(window, leaf).click()
    await expect(tabs(window)).toHaveCount(1)
    await twisty(outer).click()
    await expect(treeRow(window, leaf)).toHaveCount(0)
    expect(await clickMenuItem(app, ['View', 'Show File Tree']), 'the menu item did not untick').toBe(false)
    await expect(window.locator('[role="tree"]')).toHaveCount(0)

    await tabs(window).click({ button: 'right' })
    await window.getByRole('menuitem', { name: 'Reveal in File Browser' }).click()

    await expect(fileRow(window, leaf)).toHaveAttribute('aria-selected', 'true')
    await expect(window.locator('[role="treeitem"][aria-selected="true"]')).toHaveCount(1)
    const checked = await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('view-show-file-tree')?.checked)
    expect(checked, 'the View menu still says the tree is hidden').toBe(true)
  } finally {
    await close()
  }
})

test('an edit raises the dirty dot, and ⌘S clears it and writes the bytes', async () => {
  const { app, window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = seed(workspace, { 'edit.txt': 'original' })('edit.txt')

  try {
    await openFile(window, path)
    await expect.poll(() => editorText(window)).toBe('original')
    const dot = dirtyDot(window)
    await expect(dot, 'the tab was dirty before anything was typed').toHaveCount(0)

    await viewLines(window).click()
    await window.keyboard.press('End')
    await window.keyboard.type('-EDITED')
    await expect(dot, 'no dirty dot after an edit').toHaveCount(1)
    expect(readFileSync(path, 'utf8'), 'the edit reached the disk before ⌘S').toBe('original')

    await clickMenuItem(app, ['File', 'Save'])
    await expect(dot, 'the dirty dot survived the save').toHaveCount(0)
    expect(readFileSync(path, 'utf8')).toBe('original-EDITED')
  } finally {
    await close()
  }
})

test('a clean open tab takes up an edit made to its file on disk', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = seed(workspace, { 'watched.txt': 'before' })('watched.txt')

  try {
    await openFile(window, path)
    await expect.poll(() => editorText(window)).toBe('before')

    writeFileSync(path, 'after', 'utf8')
    await expect
      .poll(() => editorText(window), { message: 'the editor never picked up the change on disk' })
      .toBe('after')
    // Taking up the disk's text is not the same as being edited: the tab has to stay clean.
    await expect(dirtyDot(window)).toHaveCount(0)
  } finally {
    await close()
  }
})

/**
 * `.viewer-alert` is a fixed 360px inside a column whose minimum is 240px and which hides its
 * overflow, so at the minimum the buttons are arithmetic away from being cut off — and a modal
 * whose only way out is off screen is a stuck window. Only a laid-out window settles it.
 */
test('the alert keeps its buttons inside the viewer at the column’s minimum width', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = seed(workspace, { 'edit.txt': 'original' })('edit.txt')

  try {
    await openFile(window, path)
    await viewLines(window).click()
    await window.keyboard.type('!')
    await expect(dirtyDot(window)).toHaveCount(1)

    await narrowViewerToMinimum(window)

    const viewer = window.locator('.file-viewer')
    const column = await viewer.boundingBox()
    if (column === null) throw new Error('The viewer column has no box')
    // MIN_VIEWER_PX. A drag that stopped short of it would make the check below far too easy.
    expect(column.width).toBeCloseTo(240, 0)

    await tabs(window).getByRole('button', { name: /^Close / }).click()
    const buttons = window.getByRole('alertdialog').getByRole('button')
    await expect(buttons).toHaveCount(3)

    const labels: string[] = []
    for (const button of await buttons.all()) {
      const label = (await button.textContent()) ?? ''
      labels.push(label)
      const box = await button.boundingBox()
      if (box === null) throw new Error(`The ${label} button has no box`)
      expect(box.width, `${label} is drawn with no width`).toBeGreaterThan(0)
      expect(box.x, `${label} is cut off the left of the column`).toBeGreaterThanOrEqual(column.x)
      expect(box.x + box.width, `${label} is cut off the right of the column`).toBeLessThanOrEqual(
        column.x + column.width,
      )
      // Inside its own button, too: a label the box clips is as unreadable as one the column does.
      const clipped = await button.evaluate((element) => element.scrollWidth > element.clientWidth + 1)
      expect(clipped, `the ${label} label is clipped inside its button`).toBe(false)
    }
    // Named rather than counted, so a loop over the wrong three elements cannot pass quietly.
    expect(labels).toEqual(['Save', 'Don’t Save', 'Cancel'])
  } finally {
    await close()
  }
})
