# StewardX Rewrite Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rewrite Steward as StewardX on VS Code's stack — Electron, TypeScript, Monaco, xterm.js, hand-written DOM — one phase at a time, with both apps installable and usable side by side until the last phase.

**Architecture:** A new Electron app lives in `stewardx/` at the repo root. The Swift app stays where it is and keeps working. Each phase adds one working slice of StewardX and is merged to `main` on its own. StewardX reads Steward's `workspaces.json` read-only until it grows write operations, then forks its own copy.

**Tech Stack:** Electron · TypeScript (strict) · esbuild · hand-written DOM + VS Code design tokens + `@vscode/codicons` · `monaco-editor` · `@xterm/xterm` + `node-pty` · `node --test`

**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`

## Global Constraints

- **Eight dependencies total.** Ships: `monaco-editor`, `@xterm/xterm`, `@xterm/addon-fit`, `node-pty`, `@vscode/codicons`. Build: `electron`, `typescript`, `esbuild`. Phase 8 may add `markdown-it`. Anything else must be argued for in that phase's plan, against the budget in the spec.
- **No UI framework.** Hand-written DOM through the 25-line `h()` helper in `src/renderer/dom.ts`. No React, no virtual DOM, no component library.
- **No test framework.** `node --test --experimental-strip-types`. No enums, namespaces, or parameter properties in TypeScript — the stripper cannot handle them.
- Every push to `main` leaves **both** apps buildable and launchable. The Swift tree is deleted only in Phase 11.
- Bundle id `com.adimoldovan.StewardX` (release) / `com.adimoldovan.StewardX.debug` (dev). Display name `StewardX` / `StewardX Dev`.
- Config directory `~/.config/stewardx/`. Never write to `~/.config/steward/`.
- Claude hook env var is `STEWARDX_SPACE_ID`, never `STEWARD_SPACE_ID`.
- Renderer runs with `contextIsolation: true`, `nodeIntegration: false`. All privileged work goes through the typed preload bridge.
- TypeScript `strict: true`. No `any` that survives review.
- Ported logic arrives with its translated tests in the same commit.
- Pin every dependency exactly (`npm i -E`).

## How this plan is written

Phase 0 is written to the usual bite-sized granularity, because it is the phase we
execute next and its details are decidable now.

Phases 1 to 11 are written as **milestone specs**: scope, the Swift files each one
replaces, and the acceptance test that says it is done. Each gets its own detailed plan
document, written when that phase starts. Writing eleven phases of bite-sized steps
today would produce a document that is wrong by Phase 2 — the shape of the components is
not knowable until Phase 0 and 1 exist.

**Order of the phases is not arbitrary.** Terminals come before files so that Phase 2
makes StewardX a usable daily driver. Everything after Phase 2 is additive.

---

## Phase 0: Skeleton and parallel install

**Goal:** an empty StewardX window opens next to Steward, from a one-command script, with VS Code's colours and eight dependencies.

**Files:**
- Create: `stewardx/package.json`
- Create: `stewardx/tsconfig.json`
- Create: `stewardx/esbuild.mjs`
- Create: `stewardx/src/main/main.ts`
- Create: `stewardx/src/main/paths.ts`
- Create: `stewardx/src/preload/preload.ts`
- Create: `stewardx/src/renderer/dom.ts`
- Create: `stewardx/src/renderer/index.html`
- Create: `stewardx/src/renderer/main.ts`
- Create: `stewardx/src/renderer/theme.css`
- Create: `stewardx/test/paths.test.ts`
- Create: `stewardx/test/dom.test.ts`
- Create: `stewardx/run.sh`
- Create: `stewardx/.gitignore`
- Modify: `AGENTS.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `configDir(): string` — from `src/main/paths.ts`, returns `~/.config/stewardx`.
  - `stewardConfigDir(): string` — returns `~/.config/steward`, the frozen app's directory, for read-only access in Phase 1.
  - `h(tag, attrs?, ...children)` and `interface View { readonly el: HTMLElement; dispose(): void }` — from `src/renderer/dom.ts`. Every later phase builds its UI from these two and nothing else.
  - `window.stewardx` — the preload bridge object, typed in `src/preload/preload.ts`. Phase 0 exposes only `versions`.

- [ ] **Step 1: Scaffold the package**

```bash
mkdir -p stewardx/src/{main,preload,renderer} stewardx/test
cd stewardx
npm init -y
npm i -E -D electron typescript esbuild
npm i -E @vscode/codicons
```

Three dev dependencies, one runtime. Monaco, xterm and node-pty arrive in the phases
that need them — Phase 3 and Phase 2. Do not install them now.

Replace the generated `stewardx/package.json` with:

```json
{
  "name": "stewardx",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "out/main/main.cjs",
  "scripts": {
    "build": "node esbuild.mjs",
    "dev": "node esbuild.mjs --watch",
    "start": "npm run build && electron .",
    "typecheck": "tsc --noEmit",
    "test": "node --test --experimental-strip-types test/*.test.ts"
  }
}
```

Keep the `dependencies` and `devDependencies` blocks npm just wrote.

- [ ] **Step 2: TypeScript config**

`stewardx/tsconfig.json`. `allowImportingTsExtensions` matters: `node --test` runs the
source, so test files import `./paths.ts` with the extension, and `tsc` must accept that.

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2022", "DOM"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src", "test", "esbuild.mjs"]
}
```

- [ ] **Step 3: Build script**

`stewardx/esbuild.mjs`:

```js
import * as esbuild from 'esbuild'

const watch = process.argv.includes('--watch')
const common = { bundle: true, sourcemap: true, logLevel: 'info' }

const builds = [
  { ...common, entryPoints: ['src/main/main.ts'], outfile: 'out/main/main.cjs', platform: 'node', format: 'cjs', external: ['electron'] },
  { ...common, entryPoints: ['src/preload/preload.ts'], outfile: 'out/preload/preload.cjs', platform: 'node', format: 'cjs', external: ['electron'] },
  { ...common, entryPoints: ['src/renderer/main.ts'], outfile: 'out/renderer/main.js', platform: 'browser', format: 'esm', loader: { '.ttf': 'file' }, assetNames: '[name]' },
]

for (const config of builds) {
  if (watch) await (await esbuild.context(config)).watch()
  else await esbuild.build(config)
}
```

esbuild follows the `import './theme.css'` in `main.ts` and writes `out/renderer/main.css`
beside the JS. The `.ttf` loader copies the codicon font next to it.

- [ ] **Step 4: Write the failing test for the config paths**

`stewardx/test/paths.test.ts`:

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { configDir, stewardConfigDir } from '../src/main/paths.ts'

test('StewardX config goes in its own directory', () => {
  assert.match(configDir(), /\/\.config\/stewardx$/)
})

test('the frozen Swift app config directory is known', () => {
  assert.match(stewardConfigDir(), /\/\.config\/steward$/)
})

test('the two apps never share a directory', () => {
  assert.notEqual(configDir(), stewardConfigDir())
})
```

- [ ] **Step 5: Run the test to verify it fails**

Run: `cd stewardx && npm test`
Expected: FAIL — `Cannot find module '../src/main/paths.ts'`.

- [ ] **Step 6: Implement the paths module**

`stewardx/src/main/paths.ts`:

```ts
import { homedir } from 'node:os'
import { join } from 'node:path'

/** StewardX's own config directory. Never Steward's — see the rewrite design doc. */
export function configDir(): string {
  return join(homedir(), '.config', 'stewardx')
}

/** The frozen Swift app's config directory. Read-only until Phase 5 forks a copy. */
export function stewardConfigDir(): string {
  return join(homedir(), '.config', 'steward')
}
```

- [ ] **Step 7: Run the test to verify it passes**

Run: `cd stewardx && npm test`
Expected: `# pass 3`.

- [ ] **Step 8: Write the failing test for the DOM helper**

`stewardx/test/dom.test.ts`. It runs under Node with no DOM, so it stubs the three
methods `h()` touches. That is cheaper than pulling in jsdom, and it pins the contract:
`h()` must use only `createElement`, `setAttribute`, `addEventListener`, and `append`.

```ts
import { test } from 'node:test'
import assert from 'node:assert/strict'

class FakeElement {
  attrs = new Map<string, string>()
  listeners = new Map<string, unknown>()
  children: unknown[] = []
  setAttribute(name: string, value: string) { this.attrs.set(name, value) }
  addEventListener(type: string, fn: unknown) { this.listeners.set(type, fn) }
  append(...nodes: unknown[]) { this.children.push(...nodes) }
}

const created: string[] = []
;(globalThis as { document?: unknown }).document = {
  createElement(tag: string) { created.push(tag); return new FakeElement() },
}

const { h } = await import('../src/renderer/dom.ts')

test('sets attributes and skips null and false', () => {
  const el = h('div', { class: 'row', title: null, hidden: false, tabindex: 0 }) as unknown as FakeElement
  assert.deepEqual([...el.attrs], [['class', 'row'], ['tabindex', '0']])
})

test('binds on* keys as listeners, lowercased and unprefixed', () => {
  const fn = () => {}
  const el = h('div', { onClick: fn }) as unknown as FakeElement
  assert.equal(el.listeners.get('click'), fn)
})

test('appends children and drops empty ones', () => {
  const el = h('div', {}, 'a', null, undefined, 'b') as unknown as FakeElement
  assert.deepEqual(el.children, ['a', 'b'])
})
```

- [ ] **Step 9: Run it to verify it fails**

Run: `cd stewardx && npm test`
Expected: FAIL — `Cannot find module '../src/renderer/dom.ts'`.

- [ ] **Step 10: Write the DOM helper — the whole UI layer**

`stewardx/src/renderer/dom.ts`:

```ts
/** A component owns its element and disposes what it made. That is the entire contract. */
export interface View {
  readonly el: HTMLElement
  dispose(): void
}

type Child = Node | string | null | undefined
type Attrs = Record<string, string | number | boolean | EventListener | null | undefined>

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue
    if (typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value)
    else el.setAttribute(key, String(value))
  }
  for (const child of children) if (child != null) el.append(child)
  return el
}
```

- [ ] **Step 11: Run it to verify it passes**

Run: `cd stewardx && npm test`
Expected: `# pass 6`.

- [ ] **Step 12: Commit the foundation**

```bash
git add stewardx/package.json stewardx/package-lock.json stewardx/tsconfig.json \
        stewardx/esbuild.mjs stewardx/src/main/paths.ts stewardx/src/renderer/dom.ts stewardx/test
git commit -m "StewardX: config paths and the DOM helper"
```

- [ ] **Step 13: Write the main process**

`stewardx/src/main/main.ts`:

```ts
import { app, BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const isDev = !app.isPackaged

app.setName(isDev ? 'StewardX Dev' : 'StewardX')

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1600,
    height: 1000,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#1f1f1f',
    webPreferences: {
      preload: join(here, '..', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  void window.loadFile(join(here, '..', 'renderer', 'index.html'))
}

void app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
```

- [ ] **Step 14: Write the preload bridge**

`stewardx/src/preload/preload.ts`:

```ts
import { contextBridge } from 'electron'

/** The whole privileged surface the renderer can see. It grows one method at a time. */
const api = {
  versions: {
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
  },
}

export type StewardXApi = typeof api

contextBridge.exposeInMainWorld('stewardx', api)

declare global {
  interface Window {
    stewardx: StewardXApi
  }
}
```

- [ ] **Step 15: Write the theme**

`stewardx/src/renderer/theme.css` — VS Code Dark Modern's tokens. Add tokens here as
components need them. No colour is written anywhere else in the app.

```css
@import url('@vscode/codicons/dist/codicon.css');

:root {
  --vscode-font-family: -apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", sans-serif;
  --vscode-font-size: 13px;
  --vscode-editor-font-family: "SF Mono", Menlo, Monaco, "Courier New", monospace;

  --vscode-foreground: #cccccc;
  --vscode-descriptionForeground: #9d9d9d;
  --vscode-focusBorder: #0078d4;
  --vscode-editor-background: #1f1f1f;
  --vscode-editor-foreground: #cccccc;
  --vscode-sideBar-background: #181818;
  --vscode-sideBar-border: #2b2b2b;
  --vscode-list-hoverBackground: #2a2d2e;
  --vscode-list-activeSelectionBackground: #04395e;
  --vscode-list-activeSelectionForeground: #ffffff;
  --vscode-titleBar-activeBackground: #181818;
  --vscode-panel-border: #2b2b2b;
  --vscode-tab-activeBackground: #1f1f1f;
  --vscode-tab-inactiveBackground: #181818;
  --vscode-terminal-background: #1f1f1f;
  --vscode-terminal-foreground: #cccccc;
}

html, body, #root {
  height: 100%;
  margin: 0;
}

body {
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
  color: var(--vscode-foreground);
  background: var(--vscode-editor-background);
  -webkit-font-smoothing: antialiased;
  user-select: none;
  cursor: default;
}
```

- [ ] **Step 16: Write the renderer entry**

`stewardx/src/renderer/index.html`:

```html
<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:;" />
    <title>StewardX</title>
    <link rel="stylesheet" href="./main.css" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./main.js"></script>
  </body>
</html>
```

`stewardx/src/renderer/main.ts` — the first component, and the pattern every later one
follows:

```ts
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

document.getElementById('root')!.append(placeholder().el)
```

- [ ] **Step 17: Run it**

Run: `cd stewardx && npm start`
Expected: a dark window titled StewardX, showing a codicon and the Electron version.
Steward must be unaffected — check both apps sit in the Dock at once.

- [ ] **Step 18: Add the dev script**

`stewardx/run.sh`, the counterpart of the repo's `build-and-run.sh`:

```bash
#!/usr/bin/env bash
#
# run.sh — build and launch StewardX Dev.
#
# The counterpart of the repo's ./build-and-run.sh, which builds the frozen Swift app.
# Both apps can run at once: different bundle ids, names, and config directories.
set -euo pipefail
cd "$(dirname "$0")"
[[ -d node_modules ]] || npm ci
npm run build
exec npx electron .
```

Run: `chmod +x stewardx/run.sh && ./stewardx/run.sh`
Expected: the same window as Step 17.

- [ ] **Step 19: Ignore build output**

`stewardx/.gitignore`:

```
node_modules/
out/
dist/
```

- [ ] **Step 20: Tell the agents the repo now holds two apps**

Add to `AGENTS.md`, above the existing UI-test warning:

```markdown
This repo holds two apps while the rewrite runs (see
`docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`):

- **Steward** — the frozen SwiftUI app at the repo root. Build with `./build-and-run.sh`,
  test with `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation`.
  Change it only to fix something that blocks daily use.
- **StewardX** — the Electron rewrite in `stewardx/`. Build and run with `./stewardx/run.sh`,
  test with `cd stewardx && npm test`. New work goes here.

StewardX keeps a hard dependency budget: eight packages, listed in the design doc. No UI
framework and no test framework. Do not add a dependency without changing that doc first.
```

Add a short "Rewrite in progress" section at the top of `README.md` pointing at the
design doc and at branch `1.0-macos-native`.

- [ ] **Step 21: Commit**

```bash
git add stewardx AGENTS.md README.md
git commit -m "StewardX: an Electron window that runs beside the Swift app"
```

**Acceptance:** `./build-and-run.sh` and `./stewardx/run.sh` both work, from the same
checkout, at the same time, without either app noticing the other. `npm ls --depth=0`
in `stewardx/` lists four packages.

---

## Phase 1: Workspaces and the sidebar (read-only)

**Goal:** StewardX's sidebar lists your real workspaces, with groups, worktrees, and selection.

**Replaces:** `Steward/Models/Workspace.swift`, `WorkspaceGrouping.swift`, `SidebarItem.swift`, `WorkspaceSidebarNavigation.swift`, `SidebarTypeSelect.swift`, `LenientDecoding.swift`, `WorktreeLabels.swift`, `ActiveWorkspaceFilter.swift`, `Steward/Stores/WorkspaceStore.swift` (read path only), `Steward/Views/WorkspaceListView.swift`, `WorkspaceStatus.swift`.

**Scope:**
- Parse `~/.config/steward/workspaces.json` **read-only**, with the same lenient decoding — an unknown or malformed workspace is skipped, not fatal.
- The grouping rule from the README: a group sits where its first member sits, later members are gathered into it, worktrees stay under their parent inside the group.
- Collapsed groups remembered in a JSON file under `~/.config/stewardx/`, the counterpart of `UserDefaults`. `fs.writeFile`, no dependency.
- Row appearance: type badge, colour by state, chevrons. Uses only `theme.css` tokens and codicons.
- ⌘1..9 selection.
- No write operations. No terminals yet.

**On the DOM layer:** the sidebar is the first real test of `h()` and `View`. A list of a
few hundred rows rebuilt on every change is fine at this size — measure before writing a
virtualised list. If it needs one, that is our own code, not a dependency.

**Tests:** translate `StewardTests`' workspace, grouping, and navigation tests to
`node --test`. They are pure logic and should port almost line for line.

**Acceptance:** open StewardX with your real config; the sidebar is indistinguishable from Steward's, including group order and worktree nesting. Selecting a row changes the (still empty) detail pane. Steward is unaffected.

---

## Phase 2: Terminals — the point of no return

**Goal:** StewardX becomes usable for a full working day.

**Replaces:** `Steward/Terminal/*` (all six files), `Steward/Views/SplitView.swift`, `Steward/Focus/PaneFocus.swift`.

**Adds:** `node-pty`, `@xterm/xterm`, `@xterm/addon-fit`.

**Scope:**
- `node-pty` in the main process. **First step of this phase:** install it, import it from
  Electron's main process, and open one pty. It is N-API so it should need no rebuild —
  prove that before writing anything else. If it fails, add `@electron/rebuild` and note
  the exception in the design doc's dependency budget.
- Two panes per workspace: one auto-running `claude`, one free login shell, both rooted at the workspace path.
- xterm.js in the renderer, `@xterm/addon-fit` for sizing. Mouse reporting **on** — one of the two reasons for the rewrite. Skip `addon-webgl` until the canvas renderer is measured and found wanting.
- Session lifecycle keyed by workspace id, matching `TerminalSessionManager`: sessions survive workspace switches, and a workspace is "running" when a pane is alive.
- Claude session pinning, ported from `ClaudeSpaceStore`: the `--settings` hook file under `~/.config/stewardx/claude-sessions/`, `STEWARDX_SPACE_ID`, per-space `live-session` sidecars, `--resume` / `--session-id`.
- **Memory:** keep the pty for every running workspace, but dispose the xterm view of a workspace you are not looking at and rebuild it from `node-pty`'s buffered output on return. Do this in this phase, not later — retrofitting it after the UI settles is harder.

**Tests:** `node --test` for the hook settings string, the space-id resolution, and the session lifecycle. The pty and the terminal view are judged by hand.

**Acceptance:** pick a workspace, talk to Claude in the left pane, run `git status` in the right one, switch workspaces and come back to both still live. Drive a Claude Code menu with the **mouse** — the thing Steward cannot do.

---

## Phase 3: Files — browser, Monaco, tabs

**Goal:** browse and edit files without leaving StewardX.

**Replaces:** `Steward/Files/` except the markdown files (Phase 8) and the diff files (Phase 4) — so `BrowserPane`, `FileBrowserView`, `FileNode`, `FileDocument`, `FileTabs`, `FileTabCloser`, `EditorPane`, `ActiveFileSaver`, `FileSystemWatcher`, `WorkspaceFileEnumerator`, `FileIcon`, `FilePathFormatter`, `BrowserExpansion`, `DelayedProgressView`; plus `Steward/Stores/WorkspaceFilesManager.swift` and `WorkspaceLayoutStore.swift`.

**Adds:** `monaco-editor`. Nothing else.

**Scope:**
- File tree with lazy loading and remembered expansion.
- **The watcher is ours.** `fs.watch(root, { recursive: true })` — on macOS that is FSEvents, in the standard library, verified to report nested paths. Wrap it in a debounce and an ignore list, which is what a watcher library mostly is. `FSEventStreamWrapper` in the Swift app is the same shape; port its behaviour.
- Monaco as the editor, with VS Code's own themes. This is where the look lands.
- Tabs, dirty state, save, external-reload handling.
- Per-workspace open-tab and layout persistence under `~/.config/stewardx/`.
- Images with `<img>`; PDFs with `<embed>` first, since Chromium has a viewer — only if that fails does pdf.js get argued for. Everything else gets "Open externally". This is where QuickLook is lost.

**Acceptance:** #69 is gone — a long line scrolls horizontally with word-wrap off. Folding works. The vendored `Packages/CodeEditTextView` has no counterpart in StewardX.

---

## Phase 4: Git — changed files and diff

**Replaces:** `Steward/Git/` except the worktree files — so `GitProcess`, `GitStatusReader`, `GitStatusParser`, `GitFileStatus`, `GitDiffReader`, `DiffSource`, `WordDiff`, `GitStageService`, `GitSyncService`, `GitRepositoryDetector`, `ChangedFilesView`, `DiffLineNumbers`, `DiffHighlightProvider`, `GenerationalRefresh`, `GitActionError`; plus `Steward/Views/RenameBranchSheet.swift`.

**Adds:** nothing. `child_process` runs git; Monaco's diff editor is already installed.

**Scope:** the changed-files pane, staging and unstaging, Monaco's diff editor in place of `DiffPane`, branch menu with fetch/pull/push, generational refresh so a slow git call cannot overwrite a newer result.

**Acceptance:** the changed-files pane and diffs match Steward's, and the diff view is Monaco's — with folding, which Steward's `DiffPane` had to disable.

---

## Phase 5: Workspace management — StewardX starts writing

**Goal:** you no longer need Steward to manage workspaces. **This is where the config forks.**

**Replaces:** `WorkspaceStore` write paths, `Steward/Views/WorkspaceSettingsView.swift`, `NewGroupSheet.swift`, `CommandPaletteView.swift`, `CommandPaletteMatcher.swift`, `WorkspaceCommandsView.swift`, `WorkspaceMenuCommands.swift`, `ActivityPane.swift`, `RefreshOnActivation.swift`, `Steward/Models/StewardSettings.swift`, `WorkspaceSettings.swift`, `CommandShortcut.swift`, `Steward/Services/ActivityLog.swift`, `Clipboard.swift`, `ExternalApps.swift`, `FileOperations.swift`.

**Adds:** nothing. Persistence is `fs.writeFile` to a temp file plus `fs.rename`, exactly as `WorkspaceStore` does it.

**Scope:**
- Copy `~/.config/steward/workspaces.json` to `~/.config/stewardx/workspaces.json` on first launch of this version. From here StewardX writes only its own copy.
- `File ▸ Re-import from Steward` for the drift.
- Add, remove, reorder, rename, group (including drag-onto-group), archive.
- Atomic writes — a crash mid-write must not lose the config.
- Per-workspace settings, workspace commands, the command palette, the activity log.

**Acceptance:** add a workspace in StewardX; Steward's config is untouched. Both apps still open.

---

## Phase 6: Worktrees

**Replaces:** `GitWorktreeService`, `WorktreeCoordinator`, `WorktreeBranchDetector`, `WorktreeBranchWatcher`, `AutoPullCoordinator`, `GitPullService`, `Steward/Models/WorktreeName.swift`, `WorktreeNameGenerator.swift`, `NewWorktreeSource.swift`, `Steward/Views/NewWorktreeSheet.swift`, `ArchivedWorktreesView.swift`.

**Scope:** git worktrees and plain worktrees, the New Worktree sheet with all its sources (blank, card, Linear issue, prompt), the folder row for non-git workspaces, ⇧-click quick create, archive with its dirty check, auto-pull. Read the README's plain-worktree section as the specification; it is precise and current.

**Acceptance:** create a git worktree and a plain worktree; the plain one's Claude pane resumes its own conversation and not its parent's.

---

## Phase 7: Integrations — GitHub, Fizzy, Linear

**Replaces:** `Steward/GitHub/`, `Steward/Fizzy/`, `Steward/Linear/`, `Steward/Issues/`, `Steward/Views/RemoteListPane.swift`, `Steward/Services/LoginShellCLI.swift`, `ProcessRunner.swift`, `ShellQuoting.swift`.

**Adds:** nothing. `gh` and `fizzy` are subprocesses; Linear is one `fetch` call, which is in Node.

**Scope:** one CLI runner that every `gh` and `fizzy` call goes through — the rule the README sets, and the reason remote workspaces do not mix accounts. Issues pane, PRs pane, cards pane, CI status, per-worktree PR detection, PR badges. Linear's API key moves from Keychain to Electron `safeStorage`.

**Acceptance:** every pane shows what Steward's shows, and a token from the wrong account never appears.

---

## Phase 8: Markdown preview

**Replaces:** `MarkdownHTML.swift`, `MarkdownPreviewPane.swift`, `MarkdownPreviewResources.swift`, `MarkdownPreviewContextMenu.swift`, `MarkdownLinkPaste.swift`, `MarkdownHighlightProvider.swift`, `MarkdownCompositeHighlightProvider.swift`, and the `cmark-gfm` dependency.

**Adds:** `markdown-it` and its GFM plugins — the only planned addition to the budget. It is what VS Code uses.

**Scope:** rendered into a sandboxed `<iframe>`. Carry over every rule from the README's markdown section — they were all earned:
- Raw HTML rendered, dangerous tags filtered, plus a `default-src 'none'; script-src 'none'` CSP. Two layers, as GitHub does.
- `img-src https:` so build badges render, and nothing else allowed out.
- Deny navigation by default; only a reader's click routes anywhere.
- A custom protocol handler for local images, serving **only** files under the workspace root and only up to a size cap. `![](../../../../etc/passwd)` must resolve to nothing.
- Selection across the whole document, ⌘A, ⌘C that puts HTML on the pasteboard.

**Acceptance:** port `MarkdownHTMLTests` and `MarkdownPreviewWebViewTests`. The path-traversal and CSP tests must pass before this phase merges.

---

## Phase 9: Lifecycle

**Replaces:** `ActiveWorkspaceRestore.swift`, `WorkspaceEvictor.swift`, `IdleEvictionConfig.swift`, `AppQuitGuard.swift`, `AppRelauncher.swift`, `WorkspaceDeletionGuard.swift`, `Steward/Services/AsyncSemaphore.swift`, `Diag.swift`.

**Scope:** remember and restore active workspaces, with the two rules from the README — saving is suspended while the restore walks its list, and a run that opens no session writes nothing. One workspace per second. Idle eviction, off by default. Quit and deletion guards.

**Acceptance:** quit with six workspaces running; relaunch brings back six.

---

## Phase 10: Remote workspaces (OrbStack)

**Replaces:** `Steward/Services/RemoteShell.swift` and the remote paths through the CLI runner.

**Scope:** the remote-command prefix, path translation from the bridge path to the VM path, `<prefix> sh -c 'cd <vm-path> && exec …'` for panes, buttons, and every CLI call. The worktree symlink probe and its refusal message. The deliberate limits stay: no auto-pull, no plain worktrees, no auto-resume.

**Acceptance:** a remote workspace's `gh` calls hit the VM's account, not the Mac's.

---

## Phase 11: Cutover

**Adds:** `electron-builder`, for packaging only. It never ships in the app.

**Scope:**
- Package StewardX, signed with the same self-signed local certificate approach as the Swift app.
- Move `stewardx/` to the repo root, or leave it and delete the Swift tree around it — decide when we get there.
- Delete `Steward/`, `StewardTests/`, `StewardUITests/`, `Packages/`, `Tools/CrashTest/`, `project.yml`, `Steward.xcodeproj`, `build-and-run.sh`, `package.sh`.
- Rewrite `README.md` and `AGENTS.md` for one app. Delete the two known issues — Monaco fixed both.
- Keep `~/.config/steward/` untouched as the fallback.
- Tag the last Swift commit on `1.0-macos-native`.

**Acceptance:** `main` builds one app. `git log` on `1.0-macos-native` still builds the Swift one.

---

## Self-review notes

- **Coverage.** Every directory under `Steward/` appears in exactly one phase. `Steward/Assets.xcassets` is replaced by StewardX's own icon in Phase 0 and 11. `Tools/GenerateAppIcon.swift` has no counterpart and is dropped.
- **Ordering.** Phase 2 before Phase 3 is deliberate: terminals alone make the app usable, and a rewrite that is not usable early does not get finished.
- **The one-way door.** Phase 5 forks the config. Before it, going back to Steward costs nothing. After it, the two configs drift. Do not merge Phase 5 until Phases 1 to 4 have been used for real work for a week.
- **The budget holds.** Phase 0 installs 4 packages, Phase 2 adds 3, Phase 3 adds 1, Phase 8 adds `markdown-it`, Phase 11 adds a packager that never ships. Every other phase adds none.
