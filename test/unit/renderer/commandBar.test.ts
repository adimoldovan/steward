import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { CommandBarView } from '../../../src/renderer/commandBar.ts'
import type { WorkspaceCommand } from '../../../src/shared/workspace.ts'

function command(name: string, body: string, shortcut: string | null = null): WorkspaceCommand {
  return { name, command: body, shortcut }
}

function buttons(): HTMLButtonElement[] {
  return [...document.querySelectorAll('.command-bar__command')] as HTMLButtonElement[]
}

function addButton(): HTMLButtonElement {
  return document.querySelector('.command-bar__add') as HTMLButtonElement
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
  it('shows the empty state and no command buttons with no commands', () => {
    const bar = new CommandBarView([], { onRun: () => {}, onOpenSettings: () => {} })
    document.body.append(bar.el)

    expect(document.querySelector('.command-bar__empty')?.textContent).toBe('No commands — add one with +')
    expect(buttons()).toHaveLength(0)
    bar.dispose()
  })

  it('renders one button per command, labelled by name, in order', () => {
    const bar = new CommandBarView([command('test', 'swift test'), command('build', 'make build')], {
      onRun: () => {},
      onOpenSettings: () => {},
    })
    document.body.append(bar.el)

    expect(buttons().map((el) => el.textContent)).toEqual(['test', 'build'])
    expect(document.querySelector('.command-bar__empty')).toBeNull()
    bar.dispose()
  })

  it('runs the clicked command, not some other one', () => {
    const onRun = vi.fn()
    const build = command('build', 'make build')
    const bar = new CommandBarView([command('test', 'swift test'), build], { onRun, onOpenSettings: () => {} })
    document.body.append(bar.el)

    buttons()[1]!.click()

    expect(onRun).toHaveBeenCalledTimes(1)
    expect(onRun).toHaveBeenCalledWith(build)
    bar.dispose()
  })

  it('tooltips the shell command alone when there is no shortcut', () => {
    const bar = new CommandBarView([command('build', 'make build')], { onRun: () => {}, onOpenSettings: () => {} })
    document.body.append(bar.el)

    expect(buttons()[0]!.title).toBe('make build')
    bar.dispose()
  })

  it('tooltips the shell command plus the parsed shortcut display', () => {
    const bar = new CommandBarView([command('build', 'make build', 'cmd+shift+b')], {
      onRun: () => {},
      onOpenSettings: () => {},
    })
    document.body.append(bar.el)

    expect(buttons()[0]!.title).toBe('make build (⇧⌘B)')
    bar.dispose()
  })

  // MUTATION: dropping `parsedShortcut`'s null check (treating a hand-edited bad string as if it
  // parsed) leaves this red — the tooltip would try to render a shortcut that doesn't exist.
  it('falls back to the shell command alone when the stored shortcut does not parse', () => {
    const bar = new CommandBarView([command('build', 'make build', 'not a shortcut')], {
      onRun: () => {},
      onOpenSettings: () => {},
    })
    document.body.append(bar.el)

    expect(buttons()[0]!.title).toBe('make build')
    bar.dispose()
  })

  it('always shows the trailing "+", and clicking it opens settings', () => {
    const onOpenSettings = vi.fn()
    const bar = new CommandBarView([], { onRun: () => {}, onOpenSettings })
    document.body.append(bar.el)

    expect(addButton()).not.toBeNull()
    addButton().dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(onOpenSettings).toHaveBeenCalledTimes(1)
    bar.dispose()
  })

  // MUTATION: always enabling the "+" (dropping `disabled: options.onOpenSettings === null`)
  // leaves this red — clicking it would open a sheet whose edits the store would drop.
  it('disables the "+" when settings can\'t be opened, and a click does nothing', () => {
    const bar = new CommandBarView([], { onRun: () => {}, onOpenSettings: null })
    document.body.append(bar.el)

    expect(addButton().disabled).toBe(true)
    // A disabled button fires no click at all — proving the disabled attribute is really on it,
    // the same way a real pointer click would be swallowed.
    addButton().dispatchEvent(new MouseEvent('click', { bubbles: true }))
    bar.dispose()
  })

  // MUTATION: copying `command.name` instead of `command.command` leaves this red — the exact
  // invariant the Swift doc calls out as worth a test (`WorkspaceCommandsView.writeCommand`).
  it('right-click Copy command copies the shell command, not the button label', () => {
    const bar = new CommandBarView([command('Build the app', 'make build')], {
      onRun: () => {},
      onOpenSettings: () => {},
    })
    document.body.append(bar.el)

    buttons()[0]!.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
    )
    document.querySelector('.file-tree-menu__item')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith('make build')
    bar.dispose()
  })

  // Task 10b, parked: `update()`'s two branches (empty state vs. buttons) are each proven only at
  // construction time above, never at a same-instance transition between them — the 0↔1 boundary
  // a workspace switch or a settings edit actually exercises via `WorkspacePanesView.show()`.
  it('update() from zero commands to one replaces the empty state with a button', () => {
    const bar = new CommandBarView([], { onRun: () => {}, onOpenSettings: () => {} })
    document.body.append(bar.el)
    expect(document.querySelector('.command-bar__empty')).not.toBeNull()
    expect(buttons()).toHaveLength(0)

    bar.update([command('build', 'make build')])

    expect(document.querySelector('.command-bar__empty')).toBeNull()
    expect(buttons().map((el) => el.textContent)).toEqual(['build'])
    bar.dispose()
  })

  it('update() from one command to zero replaces the button with the empty state', () => {
    const bar = new CommandBarView([command('build', 'make build')], { onRun: () => {}, onOpenSettings: () => {} })
    document.body.append(bar.el)
    expect(buttons()).toHaveLength(1)

    bar.update([])

    expect(buttons()).toHaveLength(0)
    expect(document.querySelector('.command-bar__empty')?.textContent).toBe('No commands — add one with +')
    bar.dispose()
  })

  it('dispose removes the bar from the document', () => {
    const bar = new CommandBarView([command('build', 'make build')], { onRun: () => {}, onOpenSettings: () => {} })
    document.body.append(bar.el)

    bar.dispose()

    expect(document.querySelector('.command-bar')).toBeNull()
  })
})
