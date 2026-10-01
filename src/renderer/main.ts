import { h } from './dom.ts'
import { ArchivedWorktreesView } from './archivedList.ts'
import { openCommandPalette } from './commandPalette.ts'
import { openContextMenu } from './fileTreeMenu.ts'
import { bindCommandShortcuts, isBareCommandKeydown } from './commandShortcuts.ts'
import { DiffEditorView } from './diffEditor.ts'
import { createMonacoBuffer, EditorView } from './editor.ts'
import { GitRepoIDStore } from './gitRepoIDs.ts'
import { openNamePrompt } from './namePrompt.ts'
import { isOverlayOpen } from './overlay.ts'
import { pullRequestStore } from './pullRequestMaps.ts'
import { SidebarView } from './sidebar.ts'
import { sidebarResizer } from './sidebarResizer.ts'
import { WorkspaceColumnsView } from './workspaceColumns.ts'
import { WorkspacePanesView } from './workspacePanes.ts'
import { DEFAULT_CLAUDE_COMMAND } from '../shared/claudeCommand.ts'
import type { Workspace } from '../shared/workspace.ts'
import './theme.css'
import './sidebar.css'
import './panes.css'
import './fileTree.css'
import './changedFiles.css'
import './viewer.css'
import './commandPalette.css'
import './activityPane.css'
import './remoteListPane.css'
import './newWorktreeSheet.css'
import './renameBranchSheet.css'

const panes = new WorkspacePanesView({
  // `sidebar` is declared below — safe to close over here since these only run on a later click,
  // well after module init has finished assigning it (panes has to exist first: `columns` takes
  // it as `terminals`, and `sidebar`'s own `onSelect` drives `columns`).
  onOpenSettings: (workspace) => sidebar.openSettingsForWorkspace(workspace),
  canMutate: () => sidebar.canMutateNow,
  onTyped: (id) => sidebar.offerUnpark(id),
})
// One shared answer for the sidebar's git badge and the changed-files pane's mount decision
// — never disposed, on par with `panes`/`columns`/`sidebar` below: all live for the
// app's lifetime, with no top-level teardown.
const gitRepoIDs = new GitRepoIDStore()

/**
 * The viewer builds the one editor, once, when the persisted word-wrap setting arrives (ruling
 * column). It is kept here rather than reached through the viewer because View ▸ Word Wrap is the
 * editor's setting and nothing else's.
 */
let editor: EditorView | null = null
let diffEditor: DiffEditorView | null = null

const columns = new WorkspaceColumnsView({
  terminals: panes,
  viewer: {
    createEditor: (wordWrap) => {
      editor = new EditorView(wordWrap)
      return editor
    },
    createDiffEditor: (wordWrap) => {
      diffEditor = new DiffEditorView(wordWrap)
      return diffEditor
    },
    createBuffer: createMonacoBuffer,
    // Its own mirror of the map, beside the sidebar's: it decides the Pull Request chip and seeds its view.
    pullRequests: pullRequestStore(),
  },
  gitRepos: gitRepoIDs,
  onWorktreeRefusal: (message) => sidebar.showWorktreeRefusal(message),
})

// The window has no native title bar (`titleBarStyle: 'hiddenInset'`), so this row is the only
// place the window can be dragged from. Its CSS carries `-webkit-app-region: drag`.
const windowTitle = h('span', { class: 'titlebar__title' }, 'StewardX')
let sidebarVisible = true
const sidebarToggleIcon = h('span', { class: 'codicon codicon-layout-sidebar-left' })
const sidebarToggle = h(
  'button',
  {
    class: 'titlebar__sidebar-toggle',
    type: 'button',
    title: 'Toggle Sidebar (⌘B)',
    'aria-label': 'Toggle Sidebar',
    onClick: () => {
      // Main owns the answer — it also ticks the View-menu checkbox — and sends it back on
      // `menu:toggleSidebar`, which is where it is applied. Nothing is changed optimistically here.
      void window.stewardx.uiState.setSidebarVisible(!sidebarVisible).catch(() => {})
    },
  },
  sidebarToggleIcon,
)
const titleBar = h('div', { class: 'titlebar' }, sidebarToggle, windowTitle)

const homeButton = h(
  'button',
  { type: 'button', class: 'sidebar-nav-item', title: 'Home', 'aria-current': 'true', onClick: () => sidebar.showHome() },
  h('i', { class: 'codicon codicon-home' }),
  h('span', { class: 'sidebar-nav-item__label' }, 'Home'),
)
const homeView = h(
  'div',
  { class: 'home-view' },
  h('h1', { class: 'home-view__title' }, 'Welcome to StewardX'),
  h('p', { class: 'home-view__detail' }, 'Pick a workspace in the sidebar to start.'),
)

let selectedWorkspace: Workspace | null = null
const sidebar = new SidebarView((workspace) => {
  selectedWorkspace = workspace
  windowTitle.textContent = workspace?.name ?? 'StewardX'
  homeView.hidden = workspace !== null
  homeButton.setAttribute('aria-current', String(workspace === null))
  columns.show(workspace)
  // Selecting a workspace makes it active: auto-pull's selection trigger (f-103). Main keeps the id
  // as the last activated one, so its foreground trigger has something to replay.
  if (workspace !== null) window.stewardx.workspaces.activated(workspace.id)
}, gitRepoIDs)

// A worktree created from a pull request opens on its PR view (#103). Read off the same push the
// sidebar selects from, rather than through it: the flag is the viewer's business, and the viewer
// keys it by id, so nothing here depends on which of the two listeners runs first.
window.stewardx.workspaces.onSelect((id, opensPullRequest) => {
  if (opensPullRequest) columns.viewer.showPullRequestWhenDetected(id)
})

/** The app-wide claude prompt's close, kept so File ▸ Workspace Settings… cannot mount its sheet on
 * top of a live one — the pairing `overlay.ts` asks to be closed where it is created. Idempotent, so
 * a handle left behind by a prompt that already closed costs nothing. */
let closeClaudeCommandPrompt: (() => void) | null = null

/** Wide enough for a command line with a flag or two, where `.name-prompt__panel`'s own 320px is sized for
 * a worktree name. */
const COMMAND_PROMPT_WIDTH_PX = 420

/** The gear's menu. Both settings handlers close it first: they refuse while any overlay is up, and
 * a File-menu pick sends no click that would close it on its own. */
let closeSettingsMenu: (() => void) | null = null

const openWorkspaceSettings = (): void => {
  closeSettingsMenu?.()
  closeClaudeCommandPrompt?.()
  sidebar.closeCurrentOverlay()
  // A file-tree prompt may still be up, and a second scrim over it would take both down on one click.
  if (isOverlayOpen()) return
  sidebar.openSettingsForSelected()
}
window.stewardx.menu.on('menu:openSettings', openWorkspaceSettings)

// File ▸ Default Claude Command…: the app-wide command a workspace with none of its own runs.
const openDefaultClaudeCommand = (): void => {
  closeSettingsMenu?.()
  if (isOverlayOpen()) return
  void window.stewardx.uiState.defaultClaudeCommand().then((current) => {
    if (isOverlayOpen()) return
    closeClaudeCommandPrompt = openNamePrompt({
      initial: current,
      placeholder: DEFAULT_CLAUDE_COMMAND,
      width: COMMAND_PROMPT_WIDTH_PX,
      onCommit: (value) => {
        void window.stewardx.uiState
          .setDefaultClaudeCommand(value)
          .then(() => sidebar.load())
          .catch(() => {})
      },
    })
  }).catch(() => {})
}
window.stewardx.menu.on('menu:defaultClaudeCommand', openDefaultClaudeCommand)

const settingsButton: HTMLElement = h(
  'button',
  {
    type: 'button',
    class: 'sidebar-nav-item sidebar-nav-item--icon',
    title: 'Settings',
    'aria-label': 'Settings',
    onClick: () => {
      if (isOverlayOpen()) return
      // Anchored beside the button, since a keyboard click carries no pointer position. Not on it:
      // the menu would cover the gear, and a double-click's second press would pick an item.
      const { right, top } = settingsButton.getBoundingClientRect()
      closeSettingsMenu = openContextMenu(new MouseEvent('click', { clientX: right + 4, clientY: top }), [
        { label: 'Workspace Settings…', disabled: selectedWorkspace === null, run: openWorkspaceSettings },
        { label: 'Default Claude Command…', run: openDefaultClaudeCommand },
      ])
    },
  },
  h('i', { class: 'codicon codicon-settings-gear' }),
)

// The quit guard in main asks about the buffers only the viewer holds.
window.stewardx.workspaces.onEvicted((id) => columns.viewer.evict(id))
window.stewardx.lifecycle.onDirtyDocuments((ids) => columns.viewer.dirtyDocuments(ids))
window.stewardx.lifecycle.onSaveDocuments((documents) => columns.viewer.saveDocuments(documents))
window.stewardx.lifecycle.ready()

let archivedWorktrees: ArchivedWorktreesView | null = null
window.stewardx.menu.on('menu:showArchived', () => {
  // Refuse rather than mount invisibly. This modal is z-1100, and the sidebar's worktree
  // alert is a full-screen scrim at z-1300 — opened under one, the modal is unreachable *and*
  // registers its Escape handler last, so it swallows the key the alert was waiting for. The menu
  // item can't be disabled (that needs renderer→main plumbing this app hasn't got), so a click that
  // does nothing, with the alert still in front of the user, is the lesser silent failure.
  if (isOverlayOpen()) return
  archivedWorktrees?.dispose()
  archivedWorktrees = new ArchivedWorktreesView(() => {
    archivedWorktrees = null
  })
  document.body.append(archivedWorktrees.el)
})

window.stewardx.menu.on('menu:focusClaude', () => panes.focusPane('claude'))
window.stewardx.menu.on('menu:focusShell', () => panes.focusPane('shell'))
// App-wide, and the diff pane reads the same setting as the file editor.
window.stewardx.menu.on('menu:toggleWordWrap', (wrap) => {
  editor?.setWordWrap(wrap)
  diffEditor?.setWordWrap(wrap)
})

const layout = h('div', { class: 'app-layout' })
const resizer = sidebarResizer(layout, (px) => {
  void window.stewardx.uiState.setSidebarWidth(px)
})
// `.catch` because `invoke` rejects when no handler is registered yet — the renderer can reload
// ahead of main under `watch.sh`. `setWidth` itself ignores an answer that lost a race to a drag.
void window.stewardx.uiState
  .sidebarWidth()
  .then((px) => resizer.setWidth(px))
  .catch(() => {})

// The one place a collapse is applied, whichever of View ▸ Show Sidebar, ⌘B or the title bar's
// button asked for it: all three arrive on this channel, from main.
const applySidebarVisible = (visible: boolean): void => {
  sidebarVisible = visible
  layout.classList.toggle('app-layout--sidebar-collapsed', !visible)
  sidebarToggle.setAttribute('aria-expanded', String(visible))
  // The glyph reads as the sidebar's state, not as the action: the same pair VS Code uses.
  sidebarToggleIcon.className = visible
    ? 'codicon codicon-layout-sidebar-left'
    : 'codicon codicon-layout-sidebar-left-off'
}
window.stewardx.menu.on('menu:toggleSidebar', applySidebarVisible)
void window.stewardx.uiState
  .sidebarVisible()
  .then(applySidebarVisible)
  .catch(() => {})
const sidebarShell = h(
  'div',
  { class: 'sidebar-shell' },
  h('nav', { class: 'sidebar-nav' }, homeButton),
  sidebar.el,
  h('div', { class: 'sidebar-footer' }, settingsButton),
)
layout.append(titleBar, sidebarShell, resizer.el, columns.el, homeView)
document.getElementById('root')!.append(layout)

// ⌘K toggles the command palette — closed when open, otherwise opened for the selected
// workspace. Capture phase, like `archivedList.ts`'s own Escape listener, so it reaches this
// before a focused terminal's own keydown handling does. Bare ⌘K only (`isBareCommandKeydown`):
// a workspace command can never be bound to bare ⌘K itself (`BARE_COMMAND_RESERVED_KEYS`
// reserves it), but ⇧⌘K is a legal command shortcut, and this used to open the palette on top
// of running it.
let closePalette: (() => void) | null = null
document.addEventListener(
  'keydown',
  (event) => {
    if (!isBareCommandKeydown(event, 'k')) return
    event.preventDefault()
    if (closePalette !== null) {
      closePalette()
      return
    }
    if (selectedWorkspace === null) return
    closePalette = openCommandPalette(selectedWorkspace, {
      onOpenFile: (path) => columns.viewer.openPinned(path),
      onClose: () => {
        closePalette = null
      },
    })
  },
  true,
)

// One document-capture listener for every workspace command's keyboard shortcut,
// bound the same way as ⌘K above.
bindCommandShortcuts(() => selectedWorkspace)
