import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { CommandBarView } from '../../../src/renderer/commandBar.ts'
import type { WorkspaceCommand } from '../../../src/shared/workspace.ts'
import { getByRole, queryAllByRole, queryByRole, queryByText } from '../helpers/query.ts'

function command(name: string, body: string, shortcut: string | null = null): WorkspaceCommand {
  return { name, command: body, shortcut }
}

/** The command tabs, without the `zsh` tab. */
function buttons(): HTMLButtonElement[] {
  return tabs().slice(1)
}

function tabs(): HTMLButtonElement[] {
  return queryAllByRole(getByRole(document, 'tablist', { name: 'Terminals' }), 'tab') as HTMLButtonElement[]
}

const noop = { onSelect: () => {}, onRun: () => {} }

function addButton(): HTMLButtonElement {
  return getByRole(document, 'button', { name: 'Manage commands' }) as HTMLButtonElement
}

let writeText: Mock<(text: string) => Promise<void>>

beforeEach(() => {
  writeText = vi.fn(() => Promise.resolve())
  // happy-dom ships no clipboard, and `navigator` itself is not writable — read at click time, so
  // the property is what has to be replaced (the same setup `sidebarMenu.test.ts` uses).
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (text: string) => writeText(text) },
  })
})

afterEach(() => {
  document.body.replaceChildren()
})

describe('CommandBarView', () => {
  it('renders the zsh tab, then one tab per command, labelled by name, in order', () => {
    const bar = new CommandBarView([command('test', 'swift test'), command('build', 'make build')], { ...noop, onOpenSettings: () => {} })
    document.body.append(bar.el)

    expect(tabs().map((el) => el.textContent)).toEqual(['zsh', 'test', 'build'])
    expect(tabs()[0]!.getAttribute('aria-selected')).toBe('true')
    expect(queryByText(document, 'No commands — add one with +')).toBeNull()
    bar.dispose()
  })

  it('runs the clicked command when it never ran, not some other one', () => {
    const onRun = vi.fn()
    const build = command('build', 'make build')
    const bar = new CommandBarView([command('test', 'swift test'), build], { ...noop, onRun, onOpenSettings: () => {} })
    document.body.append(bar.el)

    buttons()[1]!.click()

    expect(onRun).toHaveBeenCalledTimes(1)
    expect(onRun).toHaveBeenCalledWith(build)
    bar.dispose()
  })

  // A hand-edited shortcut that does not parse must not reach the tooltip.
  it.each([
    { name: 'the shell command alone when there is no shortcut', shortcut: null, title: 'make build' },
    { name: 'the shell command plus the parsed shortcut display', shortcut: 'cmd+shift+b', title: 'make build (⇧⌘B)' },
    { name: 'the shell command alone when the stored shortcut does not parse', shortcut: 'not a shortcut', title: 'make build' },
  ])('tooltips $name', ({ shortcut, title }) => {
    const bar = new CommandBarView([command('build', 'make build', shortcut)], { ...noop, onOpenSettings: () => {} })
    document.body.append(bar.el)

    expect(buttons()[0]!.title).toBe(title)
    bar.dispose()
  })

  it('always shows the trailing "+", and clicking it opens settings', () => {
    const onOpenSettings = vi.fn()
    const bar = new CommandBarView([], { ...noop, onOpenSettings })
    document.body.append(bar.el)

    expect(addButton()).not.toBeNull()
    addButton().dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(onOpenSettings).toHaveBeenCalledTimes(1)
    bar.dispose()
  })

  // MUTATION: always enabling the "+" (dropping `disabled: options.onOpenSettings === null`)
  // leaves this red — clicking it would open a sheet whose edits the store would drop.
  it('disables the "+" when settings can\'t be opened, and a click does nothing', () => {
    const bar = new CommandBarView([], { ...noop, onOpenSettings: null })
    document.body.append(bar.el)

    expect(addButton().disabled).toBe(true)
    // A disabled button fires no click at all — proving the disabled attribute is really on it,
    // the same way a real pointer click would be swallowed.
    const clicked = vi.fn()
    addButton().addEventListener('click', clicked)
    addButton().dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(clicked).not.toHaveBeenCalled()
    bar.dispose()
  })

  // MUTATION: copying `command.name` instead of `command.command` leaves this red.
  it('right-click Copy command copies the shell command, not the button label', () => {
    const bar = new CommandBarView([command('Build the app', 'make build')], { ...noop, onOpenSettings: () => {} })
    document.body.append(bar.el)

    buttons()[0]!.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    )
    getByRole(document, 'menuitem', { name: 'Copy command' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith('make build')
    bar.dispose()
  })

  // The two branches above (empty state vs. buttons) are each proven only at construction time,
  // never at a same-instance transition — the 0↔1 boundary a workspace switch or a settings edit
  // actually exercises via `WorkspacePanesView.show()`.
  it('update() from zero commands to one replaces the empty state with a button', () => {
    const bar = new CommandBarView([], { ...noop, onOpenSettings: () => {} })
    document.body.append(bar.el)
    expect(queryByText(document, 'No commands — add one with +')).not.toBeNull()
    expect(buttons()).toHaveLength(0)

    bar.update([command('build', 'make build')])

    expect(queryByText(document, 'No commands — add one with +')).toBeNull()
    expect(buttons().map((el) => el.textContent)).toEqual(['build'])
    bar.dispose()
  })

  it('update() from one command to zero replaces the button with the empty state', () => {
    const bar = new CommandBarView([command('build', 'make build')], { ...noop, onOpenSettings: () => {} })
    document.body.append(bar.el)
    expect(buttons()).toHaveLength(1)

    bar.update([])

    expect(buttons()).toHaveLength(0)
    expect(queryByText(document, 'No commands — add one with +')?.textContent).toBe('No commands — add one with +')
    bar.dispose()
  })

  it('dispose removes the bar from the document', () => {
    const bar = new CommandBarView([command('build', 'make build')], { ...noop, onOpenSettings: () => {} })
    document.body.append(bar.el)

    bar.dispose()

    expect(queryByRole(document, 'tablist', { name: 'Terminals' })).toBeNull()
  })

  it('selects the shell when the zsh tab is clicked', () => {
    const onSelect = vi.fn()
    const bar = new CommandBarView([command('build', 'make build')], { ...noop, onSelect, onOpenSettings: () => {} })
    document.body.append(bar.el)
    bar.select('build')

    tabs()[0]!.click()

    expect(onSelect).toHaveBeenCalledWith(null)
    bar.dispose()
  })

  // MUTATION: running on every click (dropping the `isSelected` test) leaves this red — showing a
  // finished run's output would start it again.
  it('only shows a command that has run, and runs it again from its own tab', () => {
    const onSelect = vi.fn()
    const onRun = vi.fn()
    const build = command('build', 'make build')
    const bar = new CommandBarView([build], { onSelect, onRun, onOpenSettings: () => {} })
    document.body.append(bar.el)
    bar.setStatus('build', { exitCode: 0 })

    buttons()[0]!.click()
    expect(onSelect).toHaveBeenCalledWith(build)
    expect(onRun).not.toHaveBeenCalled()

    bar.select('build')
    buttons()[0]!.click()
    expect(onRun).toHaveBeenCalledWith(build)
    bar.dispose()
  })

  it('never runs a command again while it runs', () => {
    const onRun = vi.fn()
    const bar = new CommandBarView([command('build', 'make build')], { ...noop, onRun, onOpenSettings: () => {} })
    document.body.append(bar.el)
    bar.setStatus('build', 'running')
    bar.select('build')

    buttons()[0]!.click()

    expect(onRun).not.toHaveBeenCalled()
    bar.dispose()
  })

  // MUTATION: mapping every exit to `succeeded` leaves this red.
  it.each([
    { status: 'idle' as const, shown: 'idle' },
    { status: 'running' as const, shown: 'running' },
    { status: { exitCode: 0 }, shown: 'succeeded' },
    { status: { exitCode: 2 }, shown: 'failed' },
  ])('shows the $shown dot for a $status run', ({ status, shown }) => {
    const bar = new CommandBarView([command('build', 'make build')], { ...noop, onOpenSettings: () => {} })
    document.body.append(bar.el)

    bar.setStatus('build', status)

    expect(buttons()[0]!.dataset['status']).toBe(shown)
    expect(buttons()[0]!.querySelector(`.command-bar__status--${shown}`)).not.toBeNull()
    bar.dispose()
  })

  it('keeps a status and the selection across update()', () => {
    const bar = new CommandBarView([command('build', 'make build')], { ...noop, onOpenSettings: () => {} })
    document.body.append(bar.el)
    bar.setStatus('build', { exitCode: 1 })
    bar.select('build')

    bar.update([command('build', 'make build'), command('test', 'make test')])

    expect(buttons()[0]!.dataset['status']).toBe('failed')
    expect(buttons()[0]!.getAttribute('aria-selected')).toBe('true')
    expect(bar.selectedCommand).toBe('build')
    bar.dispose()
  })

  // MUTATION: dropping the listed-name test from `setStatus` leaves this red.
  it('ignores a status that comes after its command was removed', () => {
    const bar = new CommandBarView([], { ...noop, onOpenSettings: () => {} })
    document.body.append(bar.el)

    bar.setStatus('build', { exitCode: 129 })
    bar.update([command('build', 'make build')])

    expect(buttons()[0]!.dataset['status']).toBe('idle')
    bar.dispose()
  })

  it('shows one tab for a name the config repeats', () => {
    const bar = new CommandBarView([command('test', 'npm test'), command('test', 'npm run e2e')], {
      ...noop,
      onOpenSettings: () => {},
    })
    document.body.append(bar.el)

    expect(buttons().map((el) => el.title)).toEqual(['npm test'])
    bar.dispose()
  })

  it('forgets the status of a command that update() removed', () => {
    const bar = new CommandBarView([command('build', 'make build')], { ...noop, onOpenSettings: () => {} })
    document.body.append(bar.el)
    bar.setStatus('build', { exitCode: 0 })

    bar.update([])
    bar.update([command('build', 'make build')])

    expect(buttons()[0]!.dataset['status']).toBe('idle')
    bar.dispose()
  })
})
