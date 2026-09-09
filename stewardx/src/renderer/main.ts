import { h } from './dom.ts'
import { SidebarView } from './sidebar.ts'
import type { Workspace } from '../shared/workspace.ts'
import './theme.css'
import './sidebar.css'

const detailNameEl = h('span', {})
const detail = h('div', { class: 'detail-pane' }, detailNameEl)

function showWorkspace(workspace: Workspace | null): void {
  detailNameEl.textContent = workspace?.name ?? ''
}

const sidebar = new SidebarView(showWorkspace)

document.getElementById('root')!.append(h('div', { class: 'app-layout' }, sidebar.el, detail))
