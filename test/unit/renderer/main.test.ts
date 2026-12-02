import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StewardApi } from '../../../src/preload/preload.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { getByLabel, getByRole, nameOf, queryAllByRole, queryByLabel, queryByRole } from '../helpers/query.ts'
import type { Workspace, WorkspaceCommand } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'

/**
 * Imports the real `main.ts` under a full `StewardApi` stub, to prove the wiring that lives only in
 * that file. It builds the app on import, so the stubs and `#root` must exist before the dynamic
 * `import()`. `uiState.wordWrap` never resolves, so no live Monaco editor is built.
 */

function workspace(commands: WorkspaceCommand[]): Workspace {
  return makeWorkspace({ id: 'ws-1', name: 'steward', path: '/code/steward', commands })
}

interface Harness {
  /** Every workspace command run, as workspace id and command name. */
  runs: Array<{ workspaceID: string; name: string }>
  /** Every id `workspaces.activated` was called with — auto-pull's selection trigger. */
  activated: string[]
  /** How many times Home's Add Workspace button asked main for the folder picker. */
  adds: number
  /** `menu.on`'s registrations, so a test can fire a menu item the way the main process would. */
  menu: Map<string, (checked: boolean) => void>
  /** Every command Steward Settings committed. */
  claudeCommands: string[]
  startCommands: Array<{ issue: string; pullRequest: string; handover: string }>
  /** The two lifecycle handlers main.ts registers, so a test can ask them what main would. */
  lifecycle: {
    /** How many lifecycle handlers were registered when the renderer said it was ready, or null before it did. */
    readyAfter?: number | null
    dirtyDocuments?: Parameters<StewardApi['lifecycle']['onDirtyDocuments']>[0]
    saveDocuments?: Parameters<StewardApi['lifecycle']['onSaveDocuments']>[0]
    /** What `updateInstalled` answers, and the push `onUpdateInstalled` registered. */
    updateInstalled?: boolean
    onUpdateInstalled?: () => void
  }
  /** Every `workspaces.onChanged` listener: calling them is a `workspaces.json` write. */
  configChanged: Array<() => void>
}

let harness: Harness

function stubApi(ws: Workspace): StewardApi {
  harness = { runs: [], activated: [], adds: 0, menu: new Map(), claudeCommands: [], startCommands: [], lifecycle: {}, configChanged: [] }
  return stubStewardApi({
    workspaces: {
      read: () => Promise.resolve({ ok: true as const, workspaces: [ws] }),
      activated: (id) => harness.activated.push(id),
      add: () => {
        harness.adds += 1
      },
      mutate: () => Promise.resolve({ outcome: 'written' as const }),
      onChanged: (listener) => {
        harness.configChanged.push(listener)
        return () => {}
      },
    },
    uiState: {
      setStartCommands: (commands) => {
        harness.startCommands.push(commands)
        return Promise.resolve()
      },
      // Not `DEFAULT_CLAUDE_COMMAND`: the seeding test would read green off the fallback.
      defaultClaudeCommand: () => Promise.resolve('sv claude'),
      setDefaultClaudeCommand: (command: string) => {
        harness.claudeCommands.push(command)
        return Promise.resolve()
      },
      // Never resolves: keeps `FileViewerView` from ever constructing a live Monaco editor.
      wordWrap: () => new Promise<boolean>(() => {}),
      fileTreeVisible: () => Promise.resolve(false),
    },
    menu: {
      on: (channel, callback) => {
        harness.menu.set(channel, callback as (checked: boolean) => void)
        return () => harness.menu.delete(channel)
      },
    },
    terminals: {
      runCommand: (workspaceID, name) => {
        harness.runs.push({ workspaceID, name })
        return Promise.resolve('running')
      },
    },
    lifecycle: {
      onDirtyDocuments: (cb) => ((harness.lifecycle.dirtyDocuments = cb), () => {}),
      onSaveDocuments: (cb) => ((harness.lifecycle.saveDocuments = cb), () => {}),
      ready: () => {
        harness.lifecycle.readyAfter = [harness.lifecycle.dirtyDocuments, harness.lifecycle.saveDocuments].filter(Boolean).length
      },
      updateInstalled: () => Promise.resolve(harness.lifecycle.updateInstalled === true),
      onUpdateInstalled: (cb) => ((harness.lifecycle.onUpdateInstalled = cb), () => {}),
    },
    activity: {
      log: () => Promise.resolve(null),
    },
  })
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function press(init: KeyboardEventInit): void {
  document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
}

function workspaceRow(): HTMLElement {
  return getByRole(document, 'button', { name: /^steward/ })
}

function navButton(name: string): HTMLElement {
  return getByRole(getByRole(document, 'navigation'), 'button', { name })
}

// Each `boot` imports a fresh `main.ts`, and the earlier imports' document listeners stay, so ⌘K can open more than one.
function palettes(): HTMLElement[] {
  return queryAllByRole(document, 'dialog', { name: 'Command Palette' })
}

function settingsFields(): HTMLInputElement[] {
  return queryAllByRole(getByLabel(document, 'Steward Settings'), 'textbox') as HTMLInputElement[]
}

async function boot(ws: Workspace): Promise<void> {
  document.body.innerHTML = '<div id="root"></div>'
  vi.stubGlobal('steward', stubApi(ws))
  vi.resetModules()
  await import('../../../src/renderer/main.ts')
  await tick()
  workspaceRow().dispatchEvent(new Event('click', { bubbles: true }))
  await tick()
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('main.ts wiring', () => {
  // Auto-pull's selection trigger (f-103): nothing else in the renderer's selection path
  // reaches main, so a click that does not report the id leaves the whole feature with one trigger.
  it('reports the selected workspace to main as activated', async () => {
    await boot(workspace([]))

    expect(harness.activated).toEqual(['ws-1'])
  }, 20_000)

  // Without these two registrations main's quit guard gets no answer and asks "Quit anyway?".
  it('answers main’s lifecycle questions from the file viewer', async () => {
    await boot(workspace([]))

    expect(harness.lifecycle.dirtyDocuments?.(null)).toEqual([])
    expect(await harness.lifecycle.saveDocuments?.([])).toEqual({ cancelled: false, failed: [] })
  }, 20_000)

  it('shows the build label in the sidebar footer', async () => {
    await boot(workspace([]))

    expect(getByLabel(document, /^Build /).textContent).toBe('test')
  }, 20_000)

  it('hides Restart to Update until main reports a new build, then shows it on the push', async () => {
    await boot(workspace([]))
    const button = getByRole(document, 'button', { name: 'Restart to Update' })
    expect(button.hidden).toBe(true)

    harness.lifecycle.onUpdateInstalled?.()

    expect(button.hidden).toBe(false)
  }, 20_000)

  // A push sent before the page loaded is dropped, so the window asks once at startup as well.
  it('shows Restart to Update at startup when the build was already replaced', async () => {
    document.body.innerHTML = '<div id="root"></div>'
    vi.stubGlobal('steward', stubApi(workspace([])))
    harness.lifecycle.updateInstalled = true
    vi.resetModules()
    await import('../../../src/renderer/main.ts')
    await tick()

    expect(getByRole(document, 'button', { name: 'Restart to Update' }).hidden).toBe(false)
  }, 20_000)

  // Main counts a renderer that has not said ready as holding nothing, so the signal must follow both handlers.
  it('tells main it is ready once both lifecycle handlers are registered', async () => {
    await boot(workspace([]))

    expect(harness.lifecycle.readyAfter).toBe(2)
  }, 20_000)

  // MUTATION: reverting the ⌘K listener to `!event.metaKey || event.key.toLowerCase() !== 'k'`
  // leaves this red — ⇧⌘K would open the palette *and* run the bound command.
  it('⇧⌘K runs its bound command and does not open the palette', async () => {
    const ws = workspace([{ name: 'shiftcmdk', command: 'echo shiftcmdk', shortcut: 'cmd+shift+k' }])
    await boot(ws)

    press({ key: 'K', code: 'KeyK', metaKey: true, shiftKey: true })

    expect(harness.runs).toEqual([{ workspaceID: 'ws-1', name: 'shiftcmdk' }])
    expect(palettes()).toHaveLength(0)
  }, 20_000)

  // The archived list is a section of Home, so the menu item clears the selection to show it — but
  // not from under an open overlay, which would be left editing a workspace no longer on screen.
  it('View ▸ Show Archived Worktrees opens Home, and is refused while another overlay is up', async () => {
    await boot(workspace([]))
    const home = getByRole(document.body, 'region', { name: 'Home' })
    const showArchived = harness.menu.get('menu:showArchived')
    expect(showArchived, 'expected main.ts to bind menu:showArchived').toBeDefined()
    expect(home.hidden).toBe(true)

    // The palette stands in for any overlay: all of them register with the same owner.
    press({ key: 'k', metaKey: true })
    await tick()
    expect(palettes()).not.toHaveLength(0)
    showArchived!(false)
    await tick()
    expect(home.hidden).toBe(true)

    press({ key: 'k', metaKey: true })
    await tick()
    expect(palettes()).toHaveLength(0)
    const read = vi.spyOn(window.steward.workspaces, 'read')
    const scrolled: Element[] = []
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this)
    })
    showArchived!(false)
    await tick()
    scrollIntoView.mockRestore()

    expect(read, 'Home re-reads on show, so its retention captions are current').toHaveBeenCalled()
    expect(home.hidden).toBe(false)
    const archived = queryByLabel(home, 'Archived Worktrees')
    expect(archived).not.toBeNull()
    expect(scrolled, 'the archived list was not scrolled into view').toContain(archived)
    expect(workspaceRow().getAttribute('aria-current')).toBeNull()

    read.mockClear()
    showArchived!(false)
    expect(read, 'and again when Home is already up').toHaveBeenCalled()
  }, 20_000)

  it('switches between Home, Pull Requests and a workspace, and loads the pull requests when shown', async () => {
    await boot(workspace([]))
    const read = vi.spyOn(window.steward.myPullRequests, 'read')
    const home = getByRole(document.body, 'region', { name: 'Home' })
    const pulls = getByRole(document.body, 'region', { name: 'Pull Requests' })
    const homeButton = navButton('Home')
    const pullsButton = navButton('Pull Requests')
    const state = () => [home.hidden, pulls.hidden, homeButton.getAttribute('aria-current'), pullsButton.getAttribute('aria-current')]
    expect(state(), 'a workspace is selected').toEqual([true, true, 'false', 'false'])

    pullsButton.click()
    await tick()
    expect(state()).toEqual([true, false, 'false', 'true'])
    expect(read).toHaveBeenCalledOnce()

    workspaceRow().dispatchEvent(new Event('click', { bubbles: true }))
    await tick()
    expect(state()).toEqual([true, true, 'false', 'false'])

    // The archived list reads on every load; the settings load drops a superseded read before it asks.
    const homeLoads = vi.spyOn(window.steward.workspaces, 'read')
    harness.menu.get('menu:showArchived')!(false)
    await tick()
    expect(state(), 'Show Archived lives on Home').toEqual([false, true, 'true', 'false'])
    expect(homeLoads, 'Home loads once').toHaveBeenCalledOnce()

    pullsButton.click()
    homeButton.click()
    await tick()
    expect(state()).toEqual([false, true, 'true', 'false'])
  }, 20_000)

  it('reloads the page that comes back when the selected workspace is removed', async () => {
    await boot(workspace([]))
    const pullsButton = navButton('Pull Requests')
    pullsButton.click()
    await tick()
    workspaceRow().dispatchEvent(new Event('click', { bubbles: true }))
    await tick()
    const pulls = getByRole(document.body, 'region', { name: 'Pull Requests' })
    expect(pulls.hidden).toBe(true)

    const read = vi.spyOn(window.steward.myPullRequests, 'read')
    vi.spyOn(window.steward.workspaces, 'read').mockResolvedValue({ ok: true, workspaces: [] })
    for (const listener of harness.configChanged) listener()
    await tick()
    await tick()

    expect(pulls.hidden).toBe(false)
    expect(read).toHaveBeenCalledOnce()
  }, 20_000)

  it("asks main for the folder picker from Home's Add Workspace button", async () => {
    await boot(workspace([]))

    getByRole(document, 'button', { name: 'Add Workspace…' }).dispatchEvent(new Event('click', { bubbles: true }))

    expect(harness.adds).toBe(1)
  }, 20_000)

  // The one wiring nothing else covers: main is what turns the menu item into Home's settings
  // section, and a field's text into the app-wide setting.
  it('Steward ▸ Settings… opens Home at its settings, seeded with the current ones, and a change saves', async () => {
    await boot(workspace([]))
    const home = getByRole(document.body, 'region', { name: 'Home' })
    const openSettings = harness.menu.get('menu:appSettings')
    expect(openSettings, 'expected main.ts to bind menu:appSettings').toBeDefined()
    expect(home.hidden).toBe(true)

    openSettings!(false)
    await tick()
    expect(home.hidden).toBe(false)
    const [claude, issue, pullRequest, handover] = settingsFields()
    expect(document.activeElement, 'the first field takes focus').toBe(claude)
    expect([claude?.value, issue?.value, pullRequest?.value, handover?.value]).toEqual(['sv claude', '/implement', '/code-review', '/handover-pickup'])
    expect(nameOf(handover!)).toBe('Handover Command')

    claude!.value = 'sv claude --model opus'
    claude!.dispatchEvent(new Event('change', { bubbles: true }))
    issue!.value = '/fix'
    issue!.dispatchEvent(new Event('change', { bubbles: true }))
    await tick()

    expect(harness.claudeCommands).toEqual(['sv claude --model opus'])
    expect(harness.startCommands).toEqual([{ issue: '/fix', pullRequest: '/code-review', handover: '/handover-pickup' }])
  }, 20_000)

  it('saves the Tasks Folder field through main, and shows main’s refusal under it', async () => {
    await boot(workspace([]))
    const setTasksFolder = vi.spyOn(window.steward.uiState, 'setTasksFolder').mockResolvedValue('not a full path')
    harness.menu.get('menu:appSettings')!(false)
    await tick()
    const settings = getByLabel(document, 'Steward Settings')
    const folder = getByLabel(settings, 'Tasks Folder') as HTMLInputElement

    folder.value = 'shared/steward'
    folder.dispatchEvent(new Event('change', { bubbles: true }))
    await tick()

    expect(setTasksFolder).toHaveBeenCalledWith('shared/steward')
    expect(settings.textContent).toContain('Steward cannot use this folder: not a full path')
  }, 20_000)

  // Main's read does not queue behind its writes, so a read sent during a save could return the old
  // file and put it back in a field that has just lost focus.
  it('waits for a save before re-reading the settings, and leaves a focused field alone', async () => {
    await boot(workspace([]))
    harness.menu.get('menu:appSettings')!(false)
    await tick()
    const [, issue, pullRequest] = settingsFields()
    const { uiState } = window.steward
    let finishSave = (): void => {}
    let saved = { issue: '/implement', pullRequest: '/code-review', handover: '/handover-pickup' }
    vi.spyOn(uiState, 'setStartCommands').mockImplementation(
      (commands) => new Promise<void>((resolve) => (finishSave = () => ((saved = commands), resolve()))),
    )
    vi.spyOn(uiState, 'startCommands').mockImplementation(() => Promise.resolve(saved))

    issue!.value = '/fix'
    issue!.dispatchEvent(new Event('change', { bubbles: true }))
    pullRequest!.focus()
    pullRequest!.value = '/typing'
    const homeButton = navButton('Home')
    homeButton.click()
    await tick()
    expect(issue!.value, 'the read waits for the save').toBe('/fix')

    finishSave()
    await tick()
    await tick()
    expect(issue!.value).toBe('/fix')
    expect(pullRequest!.value, 'a focused field keeps what is typed').toBe('/typing')

    // Positive control: a field without focus does take the value from disk.
    pullRequest!.blur()
    saved = { issue: '/from-disk', pullRequest: '/code-review', handover: '/handover-pickup' }
    homeButton.click()
    await tick()
    await tick()
    expect(issue!.value).toBe('/from-disk')
    expect(pullRequest!.value).toBe('/code-review')
  }, 20_000)

  it('drops a re-read that a save overtook, rather than putting the old value back', async () => {
    await boot(workspace([]))
    harness.menu.get('menu:appSettings')!(false)
    await tick()
    const issue = settingsFields()[1]!
    let answerRead = (): void => {}
    vi.spyOn(window.steward.uiState, 'startCommands').mockImplementation(
      () =>
        new Promise((resolve) => {
          answerRead = () => resolve({ issue: '/implement', pullRequest: '/code-review', handover: '/handover-pickup' })
        }),
    )

    navButton('Home').click()
    await tick()
    issue.value = '/fix'
    issue.dispatchEvent(new Event('change', { bubbles: true }))
    const stale = answerRead
    stale()
    await tick()

    expect(issue.value).toBe('/fix')
    expect(harness.startCommands.at(-1)).toEqual({ issue: '/fix', pullRequest: '/code-review', handover: '/handover-pickup' })
    expect(answerRead, 'and reads again, after the save').not.toBe(stale)
  }, 20_000)

  it('keeps the settings fields disabled until a read works, so a save cannot blank the other command', async () => {
    let failRead = true
    await boot(workspace([]))
    const inputs = settingsFields()
    vi.spyOn(window.steward.uiState, 'startCommands').mockImplementation(() =>
      failRead ? Promise.reject(new Error('no handler')) : Promise.resolve({ issue: '/i', pullRequest: '/custom', handover: '/pickup' }),
    )
    harness.menu.get('menu:appSettings')!(false)
    await tick()
    expect(inputs.every((input) => input.disabled)).toBe(true)

    failRead = false
    harness.menu.get('menu:appSettings')!(false)
    await tick()
    expect(inputs.some((input) => input.disabled)).toBe(false)
    expect(inputs[2]!.value).toBe('/custom')
  }, 20_000)

  it('saves a focused settings field when main asks for unsaved work before a quit', async () => {
    await boot(workspace([]))
    harness.menu.get('menu:appSettings')!(false)
    await tick()
    const claude = settingsFields()[0]!
    expect(document.activeElement).toBe(claude)
    claude.addEventListener('blur', () => claude.dispatchEvent(new Event('change')))
    claude.value = 'sv claude --model opus'

    harness.lifecycle.dirtyDocuments!(null)
    await tick()

    expect(harness.claudeCommands).toEqual(['sv claude --model opus'])
  }, 20_000)

  it('saves a settings field that is being typed in when a shortcut selects a workspace', async () => {
    await boot(workspace([]))
    harness.menu.get('menu:appSettings')!(false)
    await tick()
    const claude = settingsFields()[0]!
    expect(document.activeElement).toBe(claude)
    // Chromium fires `change` when an edited field loses focus; happy-dom does not, so stand in for it.
    claude.addEventListener('blur', () => claude.dispatchEvent(new Event('change')))
    claude.value = 'sv claude --model opus'

    harness.menu.get('menu:selectNext')!(false)
    await tick()

    expect(getByRole(document.body, 'region', { name: 'Home' }).hidden).toBe(true)
    expect(harness.claudeCommands).toEqual(['sv claude --model opus'])
  }, 20_000)

  it('Steward ▸ Settings… is refused while another overlay is up', async () => {
    await boot(workspace([]))
    const home = getByRole(document.body, 'region', { name: 'Home' })
    press({ key: 'k', metaKey: true })
    await tick()
    expect(palettes()).not.toHaveLength(0)

    harness.menu.get('menu:appSettings')!(false)
    await tick()
    expect(home.hidden).toBe(true)

    // Positive control: with the palette gone, it opens.
    press({ key: 'k', metaKey: true })
    await tick()
    harness.menu.get('menu:appSettings')!(false)
    await tick()
    expect(home.hidden).toBe(false)
  }, 20_000)

  // The sidebar's own prompt is closed rather than counted as an overlay in the way, as it was
  // before the prompts had a scrim.
  it('replaces the sidebar\'s own prompt with File ▸ Workspace Settings…', async () => {
    await boot(workspace([]))
    workspaceRow().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    const rename = getByRole(document, 'menuitem', { name: 'Rename…' })
    rename.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(queryByRole(document, 'dialog', { name: 'Workspace name' })).not.toBeNull()

    harness.menu.get('menu:openSettings')!(false)
    await tick()

    expect(queryByRole(document, 'dialog', { name: 'Workspace name' })).toBeNull()
    expect(queryByRole(document, 'dialog', { name: 'Workspace Settings' })).not.toBeNull()
  }, 20_000)

  // A prompt main.ts does not own (the palette here, a file-tree prompt in the app) stays up, and a
  // second scrim over it would close both on one click.
  it('refuses File ▸ Workspace Settings… over an overlay it does not own', async () => {
    await boot(workspace([]))
    press({ key: 'k', metaKey: true })
    await tick()
    expect(palettes()).not.toHaveLength(0)

    harness.menu.get('menu:openSettings')!(false)
    await tick()

    expect(queryByRole(document, 'dialog', { name: 'Workspace Settings' })).toBeNull()
  }, 20_000)

  it('bare ⌘K still opens the palette', async () => {
    const ws = workspace([])
    await boot(ws)

    press({ key: 'k', metaKey: true })

    expect(palettes()).not.toHaveLength(0)
  }, 20_000)

  it('keeps the title bar’s Search button disabled until a workspace is selected', async () => {
    document.body.innerHTML = '<div id="root"></div>'
    vi.stubGlobal('steward', stubApi(workspace([])))
    vi.resetModules()
    await import('../../../src/renderer/main.ts')
    await tick()
    const search = getByRole(document, 'button', { name: 'Search' }) as HTMLButtonElement
    expect(search.disabled).toBe(true)

    workspaceRow().dispatchEvent(new Event('click', { bubbles: true }))
    await tick()
    expect(search.disabled).toBe(false)
    search.click()
    expect(palettes()).toHaveLength(1)
    expect(document.activeElement).toBe(getByLabel(palettes()[0]!, 'Search commands & files'))

    navButton('Home').click()
    await tick()
    expect(search.disabled).toBe(true)
  }, 20_000)

  // The palette's own tests stop at `onOpenFile`; this is the hop from there to the viewer.
  it('opens a palette file result as a pinned tab', async () => {
    await boot(workspace([]))
    vi.spyOn(window.steward.files, 'enumerate').mockResolvedValue([{ path: '/code/steward/notes.md', relativePath: 'notes.md' }])

    // The button, not ⌘K: earlier imports' ⌘K listeners would open palettes of their own.
    getByRole(document, 'button', { name: 'Search' }).click()
    await tick()
    const field = getByLabel(palettes()[0]!, 'Search commands & files') as HTMLInputElement
    field.value = 'notes'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()

    const tab = getByRole(getByRole(document, 'tablist', { name: 'Open files' }), 'tab', { name: /notes\.md/ })
    expect(tab.className).not.toContain('tab--preview')
  }, 20_000)
})
