import { h } from './dom.ts'
import { HomeView } from './home.ts'
import { MyPullRequestsView } from './myPullRequests.ts'
import { TasksPageView } from './tasksPage.ts'
import { openCommandPalette } from './commandPalette.ts'
import { openWorkspaceSwitcher } from './workspaceSwitcher.ts'
import { openContextMenu } from './fileTreeMenu.ts'
import { bindCommandShortcuts, isBareCommandKeydown } from './commandShortcuts.ts'
import { DiffEditorView } from './diffEditor.ts'
import { createMonacoBuffer, EditorView } from './editor.ts'
import { GitRepoIDStore } from './gitRepoIDs.ts'
import { isOverlayOpen } from './overlay.ts'
import { pullRequestStore } from './pullRequestMaps.ts'
import { SidebarView } from './sidebar.ts'
import { sidebarResizer } from './sidebarResizer.ts'
import { WorkspaceColumnsView } from './workspaceColumns.ts'
import { WorkspacePanesView } from './workspacePanes.ts'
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
const windowTitle = h('span', { class: 'titlebar__title' }, 'Steward')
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
      void window.steward.uiState.setSidebarVisible(!sidebarVisible).catch(() => {})
    },
  },
  sidebarToggleIcon,
)
const searchButton = h(
  'button',
  {
    class: 'titlebar__button',
    type: 'button',
    title: 'Search (⌘K)',
    'aria-label': 'Search',
    disabled: true,
    onClick: () => openPalette(),
  },
  h('span', { class: 'codicon codicon-search' }),
)
const switcherButton = h(
  'button',
  {
    class: 'titlebar__button',
    type: 'button',
    title: 'Open Workspace (⌘O)',
    'aria-label': 'Open Workspace',
    onClick: () => openSwitcher(),
  },
  h('span', { class: 'codicon codicon-multiple-windows' }),
)
const titleBar = h(
  'div',
  { class: 'titlebar' },
  sidebarToggle,
  windowTitle,
  h('div', { class: 'titlebar__tools' }, switcherButton, searchButton),
)

const homeButton = h(
  'button',
  {
    type: 'button',
    class: 'sidebar-nav-item',
    title: 'Home',
    'aria-current': 'true',
    onClick: () => showPage('home'),
  },
  h('i', { class: 'codicon codicon-home', 'aria-hidden': 'true' }),
  h('span', { class: 'sidebar-nav-item__label' }, 'Home'),
)
const pullsButton = h(
  'button',
  {
    type: 'button',
    class: 'sidebar-nav-item',
    title: 'Pull Requests',
    'aria-current': 'false',
    onClick: () => showPage('pulls'),
  },
  h('i', { class: 'codicon codicon-git-pull-request', 'aria-hidden': 'true' }),
  h('span', { class: 'sidebar-nav-item__label' }, 'Pull Requests'),
)
const tasksButton = h(
  'button',
  {
    type: 'button',
    class: 'sidebar-nav-item',
    title: 'Tasks',
    onClick: () => showPage('tasks'),
  },
  h('i', { class: 'codicon codicon-checklist', 'aria-hidden': 'true' }),
  h('span', { class: 'sidebar-nav-item__label' }, 'Tasks'),
)
// Never disposed, like `sidebar` and `columns`: they live as long as the window.
const home = new HomeView(
  () => window.steward.workspaces.add(),
  () => void sidebar.load(),
  () => tasks.reset(),
)
const pulls = new MyPullRequestsView(
  (message) => sidebar.showWorktreeRefusal(message),
  pullRequestStore(),
  (id) => sidebar.open(id),
)
const tasks = new TasksPageView((message) => sidebar.showWorktreeRefusal(message))

/** What the main area shows while no workspace is selected. */
type Page = 'home' | 'pulls' | 'tasks'
let page: Page = 'home'
let pageSwitching = false

function renderPage(): void {
  const none = selectedWorkspace === null
  home.el.hidden = !none || page !== 'home'
  pulls.el.hidden = !none || page !== 'pulls'
  tasks.el.hidden = !none || page !== 'tasks'
  homeButton.setAttribute('aria-current', String(none && page === 'home'))
  pullsButton.setAttribute('aria-current', String(none && page === 'pulls'))
  tasksButton.setAttribute('aria-current', String(none && page === 'tasks'))
}

/** `load: false` for a caller that loads Home itself, as Settings and Show Archived do. */
function showPage(next: Page, load = true): void {
  if (next !== 'home') home.commitEdits()
  page = next
  // `showHome` reports the deselection, and that report must not load Home: this function does.
  pageSwitching = true
  try {
    sidebar.showHome()
  } finally {
    pageSwitching = false
  }
  renderPage()
  // Again when the page was already up: `showHome` reports nothing then.
  if (load) loadPage()
}

function loadPage(): void {
  if (page === 'home') home.show()
  else if (page === 'pulls') pulls.show()
  else tasks.show()
}

let selectedWorkspace: Workspace | null = null
const sidebar = new SidebarView((workspace) => {
  selectedWorkspace = workspace
  windowTitle.textContent = workspace?.name ?? 'Steward'
  document.title = windowTitle.textContent
  searchButton.disabled = workspace === null
  if (workspace !== null) home.commitEdits()
  renderPage()
  // An archived or removed workspace also lands here: the page that comes back reloads.
  if (workspace === null && !pageSwitching) loadPage()
  columns.show(workspace)
  // Selecting a workspace makes it active: auto-pull's selection trigger (f-103). Main keeps the id
  // as the last activated one, so its foreground trigger has something to replay.
  if (workspace !== null) window.steward.workspaces.activated(workspace.id)
}, gitRepoIDs)

/** The gear's menu. Both settings handlers close it first: they refuse while any overlay is up, and
 * a File-menu pick sends no click that would close it on its own. */
let closeSettingsMenu: (() => void) | null = null

const openWorkspaceSettings = (): void => {
  closeSettingsMenu?.()
  sidebar.closeCurrentOverlay()
  // A file-tree prompt may still be up, and a second scrim over it would take both down on one click.
  if (isOverlayOpen()) return
  sidebar.openSettingsForSelected()
}
window.steward.menu.on('menu:openSettings', openWorkspaceSettings)

// Steward ▸ Settings…: the app-wide settings are a section of Home. Not while an overlay is up,
// for the reason Show Archived Worktrees gives below.
const openAppSettings = (): void => {
  closeSettingsMenu?.()
  if (isOverlayOpen()) return
  showPage('home', false)
  home.showSettings()
}
window.steward.menu.on('menu:appSettings', openAppSettings)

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
        { label: 'Steward Settings…', run: openAppSettings },
      ])
    },
  },
  h('i', { class: 'codicon codicon-settings-gear', 'aria-hidden': 'true' }),
)

const updateButton = h(
  'button',
  {
    type: 'button',
    class: 'sidebar-nav-item sidebar-footer__update',
    title: 'A new version is installed. Restart to use it.',
    hidden: true,
    onClick: () => window.steward.lifecycle.restart(),
  },
  h('i', { class: 'codicon codicon-debug-restart', 'aria-hidden': 'true' }),
  h('span', { class: 'sidebar-nav-item__label' }, 'Restart to Update'),
)
const addWorkspaceButton = h(
  'button',
  {
    type: 'button',
    class: 'sidebar-nav-item sidebar-footer__add',
    title: 'Add Workspace (⌘N)',
    onClick: () => void window.steward.workspaces.add(),
  },
  h('i', { class: 'codicon codicon-add', 'aria-hidden': 'true' }),
  h('span', { class: 'sidebar-nav-item__label' }, 'Add workspace'),
)
const showUpdateButton = (): void => {
  updateButton.hidden = false
}
window.steward.lifecycle.onUpdateInstalled(showUpdateButton)
void window.steward.lifecycle
  .updateInstalled()
  .then((installed) => installed && showUpdateButton())
  .catch(() => {})

// The quit guard in main asks about the buffers only the viewer holds.
window.steward.workspaces.onEvicted((id) => columns.viewer.evict(id))
window.steward.lifecycle.onDirtyDocuments((ids) => {
  home.commitEdits()
  return columns.viewer.dirtyDocuments(ids)
})
window.steward.lifecycle.onSaveDocuments((documents) => columns.viewer.saveDocuments(documents))
window.steward.lifecycle.ready()

// The archived list is a section of Home. Not while an overlay is up: switching the workspace out
// from under an open sheet would leave it editing one that is no longer on screen.
window.steward.menu.on('menu:showArchived', () => {
  if (isOverlayOpen()) return
  showPage('home', false)
  home.showArchived()
})

window.steward.menu.on('menu:focusClaude', () => panes.focusPane('claude'))
window.steward.menu.on('menu:focusShell', () => panes.focusPane('shell'))
// App-wide, and the diff pane reads the same setting as the file editor.
window.steward.menu.on('menu:toggleWordWrap', (wrap) => {
  editor?.setWordWrap(wrap)
  diffEditor?.setWordWrap(wrap)
})

const layout = h('div', { class: 'app-layout' })
const resizer = sidebarResizer(layout, (px) => {
  void window.steward.uiState.setSidebarWidth(px)
})
// `.catch` because `invoke` rejects when no handler is registered yet — the renderer can reload
// ahead of main under `watch.sh`. `setWidth` itself ignores an answer that lost a race to a drag.
void window.steward.uiState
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
window.steward.menu.on('menu:toggleSidebar', applySidebarVisible)
void window.steward.uiState
  .sidebarVisible()
  .then(applySidebarVisible)
  .catch(() => {})
const sidebarShell = h(
  'div',
  { class: 'sidebar-shell' },
  h('nav', { class: 'sidebar-nav' }, homeButton, pullsButton, tasksButton),
  sidebar.el,
  h(
    'div',
    { class: 'sidebar-footer' },
    addWorkspaceButton,
    updateButton,
    h('span', { class: 'sidebar-footer__build', role: 'note', 'aria-label': `Build ${STEWARD_BUILD}` }, STEWARD_BUILD),
    settingsButton,
  ),
)
layout.append(titleBar, sidebarShell, resizer.el, columns.el, home.el, pulls.el, tasks.el)
document.getElementById('root')!.append(layout)

// ⌘K toggles the command palette — closed when open, otherwise opened for the selected
// workspace. Capture phase, so it reaches this before a focused terminal's own keydown handling
// does. Bare ⌘K only (`isBareCommandKeydown`): a workspace command can never be bound to bare ⌘K
// itself (`BARE_COMMAND_RESERVED_KEYS` reserves it), but ⇧⌘K is a legal command shortcut, and this
// used to open the palette on top of running it.
let closePalette: (() => void) | null = null
function openPalette(): void {
  if (closePalette !== null || selectedWorkspace === null) return
  closeSwitcher?.()
  closePalette = openCommandPalette(selectedWorkspace, {
    onOpenFile: (path) => columns.viewer.openPinned(path),
    onClose: () => {
      closePalette = null
    },
  })
}
document.addEventListener(
  'keydown',
  (event) => {
    if (!isBareCommandKeydown(event, 'k')) return
    event.preventDefault()
    if (closePalette !== null) closePalette()
    else openPalette()
  },
  true,
)

// ⌘O toggles the workspace switcher, bound the way ⌘K is. It works from Home too.
let closeSwitcher: (() => void) | null = null
function openSwitcher(): void {
  if (closeSwitcher !== null) return
  closePalette?.()
  // After the palette's close: still refuse over a name prompt or a settings sheet.
  if (isOverlayOpen()) return
  closeSwitcher = openWorkspaceSwitcher(sidebar.openableWorkspaces, {
    onOpen: (id) => {
      sidebar.open(id)
      panes.focusPane('claude')
    },
    onClose: () => {
      closeSwitcher = null
    },
  })
}
document.addEventListener(
  'keydown',
  (event) => {
    if (!isBareCommandKeydown(event, 'o')) return
    event.preventDefault()
    if (closeSwitcher !== null) closeSwitcher()
    else openSwitcher()
  },
  true,
)

// One document-capture listener for every workspace command's keyboard shortcut,
// bound the same way as ⌘K above.
bindCommandShortcuts(() => selectedWorkspace)
