import { h, type View } from './dom.ts'
import './theme.css'

function placeholder(): View {
  const el = h('div', { style: 'display:grid;place-items:center;height:100%' },
    h('div', { style: 'text-align:center;color:var(--vscode-descriptionForeground)' },
      h('i', { class: 'codicon codicon-versions', style: 'font-size:32px' }),
      h('p', {}, `StewardX — Electron ${window.stewardx.versions.electron}`),
    ),
  )
  return { el, dispose: () => el.remove() }
}

const view = placeholder()
document.getElementById('root')!.append(view.el)
