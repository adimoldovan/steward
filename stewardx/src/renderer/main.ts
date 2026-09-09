import { h } from './dom.ts'
import { SidebarView } from './sidebar.ts'
import { WorkspacePanesView } from './workspacePanes.ts'
import './theme.css'
import './sidebar.css'
import './panes.css'

const panes = new WorkspacePanesView()
const sidebar = new SidebarView((workspace) => panes.show(workspace))

window.stewardx.menu.on('menu:focusClaude', () => panes.focusPane('claude'))
window.stewardx.menu.on('menu:focusShell', () => panes.focusPane('shell'))

document.getElementById('root')!.append(h('div', { class: 'app-layout' }, sidebar.el, panes.el))
