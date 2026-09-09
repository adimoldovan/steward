import * as vscode from 'vscode'
import * as path from 'path'
import * as log from './log'
import { load, group, worktreesOf, Workspace } from './workspaces'

const CLAUDE_PREFIX = 'claude:'

// ── The workspace tree ────────────────────────────────────────────────────────

type Node = { kind: 'group'; name: string | undefined; roots: Workspace[] } | { kind: 'ws'; ws: Workspace }

class WorkspaceTree implements vscode.TreeDataProvider<Node> {
  private changed = new vscode.EventEmitter<void>()
  readonly onDidChangeTreeData = this.changed.event
  private all: Workspace[] = []

  refresh(): void {
    const started = Date.now()
    this.all = load()
    log.append('scan', { count: this.all.length, ms: Date.now() - started })
    this.changed.fire()
  }

  getChildren(node?: Node): Node[] {
    if (!node) return group(this.all).map((g) => ({ kind: 'group', name: g.name, roots: g.roots }))
    if (node.kind === 'group') return node.roots.map((ws) => ({ kind: 'ws', ws }))
    return worktreesOf(this.all, node.ws).map((ws) => ({ kind: 'ws', ws }))
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'group') {
      const item = new vscode.TreeItem(node.name ?? 'Ungrouped', vscode.TreeItemCollapsibleState.Collapsed)
      item.iconPath = new vscode.ThemeIcon('folder-library')
      return item
    }
    const { ws } = node
    const kids = worktreesOf(this.all, ws).length
    const item = new vscode.TreeItem(
      ws.name,
      kids ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    )
    item.description = ws.plainWorktree ? 'plain' : ws.remoteCommand ? 'remote' : undefined
    item.tooltip = ws.path
    item.iconPath = new vscode.ThemeIcon(
      ws.parentID ? 'git-branch' : ws.remoteCommand ? 'vm' : 'repo',
    )
    // Marks the workspace this window is actually open on — the thing the tree cannot
    // show for the other 86, because the extension host only runs in this one.
    if (isCurrent(ws)) {
      item.description = `${item.description ?? ''} ● open`.trim()
      item.iconPath = new vscode.ThemeIcon('circle-filled')
    }
    item.command = { command: 'steward.open', title: 'Open', arguments: [ws] }
    return item
  }
}

function isCurrent(ws: Workspace): boolean {
  const folder = vscode.workspace.workspaceFolders?.[0]
  return !!folder && path.resolve(folder.uri.fsPath) === path.resolve(ws.path.replace(/^~/, process.env.HOME ?? '~'))
}

// ── The report webview: shows the spike's answers in the sidebar ──────────────

class Report implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view
    view.webview.options = { enableScripts: false }
    this.render()
  }

  render(): void {
    if (!this.view) return
    const entries = log.read().slice(-40).reverse()
    const switches = log
      .read()
      .filter((e) => e.kind === 'switch-complete')
      .map((e) => e.ms as number)
    const rows = entries
      .map((e) => {
        const { t, kind, ...rest } = e
        const when = new Date(t).toLocaleTimeString()
        return `<tr><td>${when}</td><td><b>${kind}</b></td><td>${escape(JSON.stringify(rest))}</td></tr>`
      })
      .join('')
    const median = switches.length
      ? [...switches].sort((a, b) => a - b)[Math.floor(switches.length / 2)]
      : undefined
    this.view.webview.html = `<!doctype html><html><head><meta charset="utf-8">
<style>
body{font:12px var(--vscode-font-family);color:var(--vscode-foreground);padding:8px}
table{border-collapse:collapse;width:100%}td{padding:2px 4px;vertical-align:top;
border-bottom:1px solid var(--vscode-panel-border);font-family:var(--vscode-editor-font-family);font-size:11px}
h3{margin:8px 0 4px}.big{font-size:20px;color:var(--vscode-textLink-foreground)}
</style></head><body>
<h3>Switch time</h3>
<div class="big">${median !== undefined ? `${median} ms` : '—'}</div>
<div>median of ${switches.length} switch(es)</div>
<h3>Log</h3>
<table>${rows}</table>
</body></html>`
  }
}

function escape(s: string): string {
  return s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c] as string)
}

// ── Activation ────────────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext): void {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  const pending = log.lastOf('switch-start')

  // Q1: how long did the folder switch take, end to end, across the host restart?
  if (pending && pending.target === folder) {
    log.append('switch-complete', { folder, ms: Date.now() - pending.t })
  }
  log.append('activate', { folder, terminals: termNames() })

  // Q1b: did the terminals come back? Restoration is async, so look again shortly after.
  setTimeout(() => {
    const names = termNames()
    log.append('terminals-after-3s', {
      folder,
      count: names.length,
      names,
      claudeRestored: names.some((n) => n.startsWith(CLAUDE_PREFIX)),
    })
    report.render()
  }, 3000)

  const tree = new WorkspaceTree()
  const report = new Report()

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('steward.workspaces', tree),
    vscode.window.registerWebviewViewProvider('steward.report', report),

    vscode.commands.registerCommand('steward.refresh', () => {
      tree.refresh()
      report.render()
    }),

    vscode.commands.registerCommand('steward.open', (ws: Workspace) => {
      const target = ws.path.replace(/^~/, process.env.HOME ?? '~')
      if (target === folder) {
        vscode.window.showInformationMessage(`Already in ${ws.name}`)
        return
      }
      // Written synchronously: the window reloads before any async write would land.
      log.append('switch-start', { from: folder, target, name: ws.name })
      void vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target), {
        forceReuseWindow: true,
      })
    }),

    vscode.commands.registerCommand('steward.claude', () => {
      const name = `${CLAUDE_PREFIX}${path.basename(folder ?? 'none')}`
      const existing = vscode.window.terminals.find((t) => t.name === name)
      if (existing) {
        existing.show()
        log.append('claude-reused', { name })
        return
      }
      const term = vscode.window.createTerminal({ name, cwd: folder, isTransient: false })
      term.sendText('claude', true)
      term.show()
      log.append('claude-created', { name })
    }),

    vscode.commands.registerCommand('steward.showLog', () =>
      vscode.workspace.openTextDocument(log.logFile).then((d) => vscode.window.showTextDocument(d)),
    ),
  )

  tree.refresh()
}

function termNames(): string[] {
  return vscode.window.terminals.map((t) => t.name)
}

export function deactivate(): void {}
