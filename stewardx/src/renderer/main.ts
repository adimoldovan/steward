import { h } from './dom.ts'
import { ArchivedWorktreesView } from './archivedList.ts'
import { openCommandPalette } from './commandPalette.ts'
import { bindCommandShortcuts, isBareCommandKeydown } from './commandShortcuts.ts'
import { DiffEditorView } from './diffEditor.ts'
import { createMonacoBuffer, EditorView } from './editor.ts'
import { GitRepoIDStore } from './gitRepoIDs.ts'
import { isOverlayOpen } from './overlay.ts'
import { pullRequestStore } from './pullRequestMaps.ts'
import { SidebarView } from './sidebar.ts'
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
  onOpenSettings: (workspace, event) => sidebar.openSettingsForWorkspace(workspace, event),
  canMutate: () => sidebar.canMutateNow,
})
// One shared answer for the sidebar's git badge and the changed-files pane's mount decision
// (ruling P4-R7) — never disposed, on par with `panes`/`columns`/`sidebar` below: all live for the
// app's lifetime, with no top-level teardown.
const gitRepoIDs = new GitRepoIDStore()

/**
 * The viewer builds the one editor, once, when the persisted word-wrap setting arrives (ruling
 * T3-R8). It is kept here rather than reached through the viewer because View ▸ Word Wrap is the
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

let selectedWorkspace: Workspace | null = null
const sidebar = new SidebarView((workspace) => {
  selectedWorkspace = workspace
  columns.show(workspace)
  // Selecting a workspace makes it active: auto-pull's selection trigger (f-103). Main keeps the id
  // as the last activated one, so its foreground trigger has something to replay.
  if (workspace !== null) window.stewardx.workspaces.activated(workspace.id)
}, gitRepoIDs)

window.stewardx.menu.on('menu:openSettings', () => sidebar.openSettingsForSelected())

// P9-R7: the quit guard in main asks about the buffers only the viewer holds.
window.stewardx.workspaces.onEvicted((id) => columns.viewer.evict(id))
window.stewardx.lifecycle.onDirtyDocuments((ids) => columns.viewer.dirtyDocuments(ids))
window.stewardx.lifecycle.onSaveDocuments((documents) => columns.viewer.saveDocuments(documents))
window.stewardx.lifecycle.ready()

let archivedWorktrees: ArchivedWorktreesView | null = null
window.stewardx.menu.on('menu:showArchived', () => {
  // P6-R45: refuse rather than mount invisibly. This modal is z-1100, and the sidebar's worktree
  // alert is a full-screen scrim at z-1300 — opened under one, the modal is unreachable *and*
  // registers its Escape handler last, so it swallows the key the alert was waiting for. The menu
  // item can't be disabled (that needs renderer→main plumbing this app hasn't got), so a click that
  // does nothing, with the alert still in front of the user, is the lesser silent failure. SwiftUI
  // declines to present a sheet over an `.alert` for the same reason.
  if (isOverlayOpen()) return
  archivedWorktrees?.dispose()
  archivedWorktrees = new ArchivedWorktreesView(() => {
    archivedWorktrees = null
  })
  document.body.append(archivedWorktrees.el)
})

window.stewardx.menu.on('menu:focusClaude', () => panes.focusPane('claude'))
window.stewardx.menu.on('menu:focusShell', () => panes.focusPane('shell'))
// App-wide, and the diff pane reads the same setting as the file editor (survey-diff §7).
window.stewardx.menu.on('menu:toggleWordWrap', (wrap) => {
  editor?.setWordWrap(wrap)
  diffEditor?.setWordWrap(wrap)
})

document.getElementById('root')!.append(h('div', { class: 'app-layout' }, sidebar.el, columns.el))

// ⌘K toggles the command palette — closed when open, otherwise opened for the selected workspace
// (#87). Capture phase, like `archivedList.ts`'s own Escape listener, so it reaches this before a
// focused terminal's own keydown handling does. Bare ⌘K only (`isBareCommandKeydown`): a workspace
// command can never be bound to bare ⌘K itself (`BARE_COMMAND_RESERVED_KEYS` reserves it), but
// ⇧⌘K is a legal command shortcut, and this used to open the palette on top of running it (task 9b
// defect, closed here).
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

// One document-capture listener for every workspace command's keyboard shortcut (task 8/10b),
// bound the same way as ⌘K above.
bindCommandShortcuts(() => selectedWorkspace)
