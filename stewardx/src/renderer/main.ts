import { h } from './dom.ts'
import { createMonacoBuffer, EditorView } from './editor.ts'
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

/**
 * The viewer builds the one editor, once, when the persisted word-wrap setting arrives (ruling
 * T3-R8). It is kept here rather than reached through the viewer because View ▸ Word Wrap is the
 * editor's setting and nothing else's.
 */
let editor: EditorView | null = null

const columns = new WorkspaceColumnsView({
  terminals: panes,
  viewer: {
    createEditor: (wordWrap) => {
      editor = new EditorView(wordWrap)
      return editor
    },
    createBuffer: createMonacoBuffer,
  },
})

const sidebar = new SidebarView((workspace) => columns.show(workspace))

window.stewardx.menu.on('menu:focusClaude', () => panes.focusPane('claude'))
window.stewardx.menu.on('menu:focusShell', () => panes.focusPane('shell'))
window.stewardx.menu.on('menu:toggleWordWrap', (wrap) => editor?.setWordWrap(wrap))

document.getElementById('root')!.append(h('div', { class: 'app-layout' }, sidebar.el, columns.el))
