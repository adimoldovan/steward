import { h } from './dom.ts'
import { ArchivedWorktreesView } from './archivedList.ts'
import { DiffEditorView } from './diffEditor.ts'
import { createMonacoBuffer, EditorView } from './editor.ts'
import { GitRepoIDStore } from './gitRepoIDs.ts'
import { SidebarView } from './sidebar.ts'
import { WorkspaceColumnsView } from './workspaceColumns.ts'
import { WorkspacePanesView } from './workspacePanes.ts'
import './theme.css'
import './sidebar.css'
import './panes.css'
import './fileTree.css'
import './changedFiles.css'
import './viewer.css'

const panes = new WorkspacePanesView()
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
  },
  gitRepos: gitRepoIDs,
})

const sidebar = new SidebarView((workspace) => columns.show(workspace), gitRepoIDs)

let archivedWorktrees: ArchivedWorktreesView | null = null
window.stewardx.menu.on('menu:showArchived', () => {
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
