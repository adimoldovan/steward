# StewardX Rewrite Implementation Plan — DONE

> **This is a record, not a plan.** Every phase is closed. It is kept for one reason: it says what
> each phase closed *on*, and two of those entries are why AGENTS.md makes you run the e2e suite —
> Phase 4 closed on a criterion that was false for two phases, and Phase 10 closed on a manual check
> with no test behind it. Delete that history and the rule reads as superstition.
>
> **Paths here are as they were written.** The TypeScript tree moved from `stewardx/` to the repo
> root at Phase 11, and the Swift tree it sat beside is gone — tagged `steward-native-final`.
>
> The eleven phase plans and the design doc were deleted at the close (Phase 11, P11-R4). They were
> execution scripts for work that is done; `git log` keeps them. The rules that outlived them — the
> seven-dependency budget, the rejections behind it, the renderer's isolation, the testing rule —
> moved into AGENTS.md, which is where a reader will now look.

**Goal:** Rewrite Steward as StewardX on VS Code's stack — Electron, TypeScript, Monaco, xterm.js, hand-written DOM — one phase at a time, with both apps installable and usable side by side until the last phase.

**Architecture:** A new Electron app lives in `stewardx/` at the repo root. The Swift app stays where it is and keeps working. Each phase adds one working slice of StewardX and is merged to `main` on its own. StewardX reads Steward's `workspaces.json` read-only until it grows write operations, then forks its own copy.

**Tech Stack:** Electron · TypeScript (strict) · esbuild · hand-written DOM + VS Code design tokens + `@vscode/codicons` · `monaco-editor` · `@xterm/xterm` + `node-pty` · Vitest + happy-dom · Playwright

## Global Constraints

- **Two dependency budgets** (now in AGENTS.md). **Shipped: seven** — `monaco-editor`, `@xterm/xterm`, `@xterm/addon-fit`, `node-pty`, `@vscode/codicons`, plus `markdown-it` and `markdown-it-footnote` in Phase 8 (P8-R4). An eighth needs an argument in the phase plan that wants it. **Build and test: not rationed** — `electron`, `typescript`, `esbuild`, `vitest`, `happy-dom`, `@playwright/test`, plus `@electron/rebuild` in Phase 2 and `electron-builder` in Phase 11.
- **No UI framework.** Hand-written DOM through the 25-line `h()` helper in `src/renderer/dom.ts`. No React, no virtual DOM, no component library. This is a *shipped* rejection; it says nothing about test tooling.
- **Every phase merges with its unit tests.** A phase whose acceptance criterion is a behaviour, not a value, also owes a Playwright test for that behaviour.
- **`npm test` is Vitest and must stay safe to run unattended.** `npm run test:e2e` launches the real app window — agents do not run it unprompted, for the reason `StewardUITests` is a separate scheme.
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

**Goal:** an empty StewardX window opens next to Steward, from a one-command script, with VS Code's colours — and both test harnesses work before any real code exists.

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
- Create: `stewardx/vitest.config.ts`
- Create: `stewardx/playwright.config.ts`
- Create: `stewardx/test/paths.test.ts`
- Create: `stewardx/test/renderer/dom.test.ts`
- Create: `stewardx/e2e/launch.spec.ts`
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
  - The Vitest and Playwright harnesses. Every later phase writes tests into `test/` and `e2e/` without touching config.
  - `window.stewardx` — the preload bridge object, typed in `src/preload/preload.ts`. Phase 0 exposes only `versions`.

- [x] **Step 1: Scaffold the package**

```bash
mkdir -p stewardx/src/{main,preload,renderer} stewardx/test stewardx/e2e
cd stewardx
npm init -y
npm i -E -D electron typescript esbuild vitest happy-dom @playwright/test
npm i -E @vscode/codicons
```

Six dev dependencies, one runtime. Monaco, xterm and node-pty arrive in the phases that
need them — Phase 3 and Phase 2. Do not install them now: the shipped budget is five and
this phase spends one of them.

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
    "test": "vitest run",
    "test:watch": "vitest",
    "test:e2e": "npm run build && playwright test"
  }
}
```

Keep the `dependencies` and `devDependencies` blocks npm just wrote.

- [x] **Step 2: TypeScript config**

`stewardx/tsconfig.json`:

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
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "types": ["node", "vitest/globals"]
  },
  "include": ["src", "test", "e2e", "esbuild.mjs", "vitest.config.ts", "playwright.config.ts"]
}
```

- [x] **Step 3: Build script**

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

- [x] **Step 4: Write the failing test for the config paths**

`stewardx/vitest.config.ts`. Two projects, because the renderer needs a DOM and the main
process must not have one — a main-process module that reaches for `document` should fail
its test, not silently pass:

```ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    projects: [
      { test: { name: 'main', environment: 'node', include: ['test/main/**/*.test.ts', 'test/*.test.ts'] } },
      { test: { name: 'renderer', environment: 'happy-dom', include: ['test/renderer/**/*.test.ts'] } },
    ],
  },
})
```

`stewardx/test/paths.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { configDir, stewardConfigDir } from '../src/main/paths'

describe('config paths', () => {
  it('puts StewardX config in its own directory', () => {
    expect(configDir()).toMatch(/\/\.config\/stewardx$/)
  })

  it('knows where the frozen Swift app keeps its config', () => {
    expect(stewardConfigDir()).toMatch(/\/\.config\/steward$/)
  })

  it('never returns the same directory for both apps', () => {
    expect(configDir()).not.toBe(stewardConfigDir())
  })
})
```

- [x] **Step 5: Run the test to verify it fails**

Run: `cd stewardx && npm test`
Expected: FAIL — `Failed to resolve import "../src/main/paths"`.

- [x] **Step 6: Implement the paths module**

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

- [x] **Step 7: Run the test to verify it passes**

Run: `cd stewardx && npm test`
Expected: PASS, 3 tests, under the `main` project.

- [x] **Step 8: Write the failing test for the DOM helper**

`stewardx/test/renderer/dom.test.ts` — a real DOM from happy-dom, so the test asserts on
what the browser actually built rather than on a stub of it. This is the pattern every
component test in Phases 1 to 8 follows.

```ts
import { describe, expect, it, vi } from 'vitest'
import { h } from '../../src/renderer/dom'

describe('h', () => {
  it('sets attributes and skips null and false', () => {
    const el = h('div', { class: 'row', title: null, hidden: false, tabindex: 0 })
    expect(el.getAttribute('class')).toBe('row')
    expect(el.getAttribute('tabindex')).toBe('0')
    expect(el.hasAttribute('title')).toBe(false)
    expect(el.hasAttribute('hidden')).toBe(false)
  })

  it('binds on* keys as listeners, lowercased and unprefixed', () => {
    const onClick = vi.fn()
    const el = h('button', { onClick })
    el.dispatchEvent(new Event('click'))
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('appends children and drops the empty ones', () => {
    const el = h('div', {}, 'a', null, undefined, h('span', {}, 'b'))
    expect(el.childNodes).toHaveLength(2)
    expect(el.textContent).toBe('ab')
  })

  it('escapes text rather than parsing it as HTML', () => {
    const el = h('div', {}, '<img src=x onerror=alert(1)>')
    expect(el.querySelector('img')).toBeNull()
  })
})
```

The last one is not decoration. Workspace names, branch names and file paths all reach
the DOM through `h()`, and they come from disk and from `git`. `append()` with a string
makes a text node; if anyone ever "improves" `h()` to use `innerHTML`, this test fails.

- [x] **Step 9: Run it to verify it fails**

Run: `cd stewardx && npm test`
Expected: FAIL — `Failed to resolve import "../../src/renderer/dom"`.

- [x] **Step 10: Write the DOM helper — the whole UI layer**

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

- [x] **Step 11: Run it to verify it passes**

Run: `cd stewardx && npm test`
Expected: PASS, 7 tests, across both projects — 3 under `main`, 4 under `renderer`.

- [x] **Step 12: Commit the foundation**

```bash
git add stewardx/package.json stewardx/package-lock.json stewardx/tsconfig.json \
        stewardx/vitest.config.ts stewardx/esbuild.mjs \
        stewardx/src/main/paths.ts stewardx/src/renderer/dom.ts stewardx/test
git commit -m "StewardX: config paths and the DOM helper"
```

- [x] **Step 13: Write the main process**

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

- [x] **Step 14: Write the preload bridge**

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

- [x] **Step 15: Write the theme**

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

- [x] **Step 16: Write the renderer entry**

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

- [x] **Step 17: Run it**

Run: `cd stewardx && npm start`
Expected: a dark window titled StewardX, showing a codicon and the Electron version.
Steward must be unaffected — check both apps sit in the Dock at once.

- [x] **Step 18: Add the dev script**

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

- [x] **Step 19: Set up the end-to-end harness**

Do it now, on a window with nothing in it. Phase 2 needs this harness to prove the
terminal takes a mouse click, and debugging a new harness at the same time as a new pty
is two problems at once.

`stewardx/playwright.config.ts`:

```ts
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
})
```

`stewardx/e2e/launch.spec.ts`:

```ts
import { test, expect, _electron as electron } from '@playwright/test'

test('the app launches and renders the shell', async () => {
  const app = await electron.launch({ args: ['.'] })
  const window = await app.firstWindow()

  await expect(window.locator('#root')).toBeVisible()
  await expect(window.locator('.codicon')).toBeVisible()
  expect(await window.title()).toBe('StewardX')

  await app.close()
})
```

- [x] **Step 20: Run the end-to-end test**

Run: `cd stewardx && npm run test:e2e`
Expected: 1 passed. A StewardX window opens and closes on its own — this is the command
agents must not run unprompted.

- [x] **Step 21: Ignore build output**

`stewardx/.gitignore`:

```
node_modules/
out/
dist/
```

- [x] **Step 22: Tell the agents the repo now holds two apps**

Add to `AGENTS.md`, above the existing UI-test warning:

```markdown
This repo holds two apps while the rewrite runs (see
`docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`):

- **Steward** — the frozen SwiftUI app at the repo root. Build with `./build-and-run.sh`,
  test with `xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation`.
  Change it only to fix something that blocks daily use.
- **StewardX** — the Electron rewrite in `stewardx/`. Build and run with `./stewardx/run.sh`,
  test with `cd stewardx && npm test`. New work goes here.

StewardX keeps a hard budget on **shipped** dependencies — five, listed in the design doc —
and no UI framework. Build and test tooling is not rationed. Do not add a shipped
dependency without changing that doc first.

`npm test` (Vitest) is safe to run any time. `npm run test:e2e` (Playwright) launches the
real app window, so treat it like `StewardUITests`: only when asked.
```

Add a short "Rewrite in progress" section at the top of `README.md` pointing at the
design doc and at branch `steward-native`.

- [x] **Step 23: Commit**

```bash
git add stewardx AGENTS.md README.md
git commit -m "StewardX: an Electron window that runs beside the Swift app"
```

**Acceptance:** `./build-and-run.sh` and `./stewardx/run.sh` both work, from the same
checkout, at the same time, without either app noticing the other. `npm test` passes 7
tests without opening a window; `npm run test:e2e` passes 1 and does open one.

---

## Phase 1: Workspaces and the sidebar (read-only) — COMPLETE

**Done** in `docs/superpowers/plans/2026-09-09-stewardx-phase-1-sidebar.md` (commits 2620c41..9f3a437).
Two corrections that plan records: there is no ⌘1..9 workspace selection in Steward (the
sidebar's keyboard route is ⌃⌘[ / ⌃⌘]), and `workspaces.json` is decoded all-or-nothing, not
leniently.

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

**Tests:** translate `StewardTests`' workspace, grouping, and navigation tests to Vitest —
pure logic, near enough line for line. The sidebar rows and group headers get component
tests under `happy-dom`. End-to-end: launch with a fixture config and assert the row order
and nesting, which is the cheapest guard against a grouping regression.

**Acceptance:** open StewardX with your real config; the sidebar is indistinguishable from Steward's, including group order and worktree nesting. Selecting a row changes the (still empty) detail pane. Steward is unaffected.

---

## Phase 2: Terminals — the point of no return — COMPLETE

**Done** in `docs/superpowers/plans/2026-09-09-stewardx-phase-2-terminals.md` (commits
2a4eca8..c4f574e). Three things that plan records against this one. `RemoteShell` is ported even
though this section does not list it: without it a workspace carrying a remote command spawns a
local shell in the OrbStack bridge directory, running the wrong identity against the VM's repo.
BEL detection lives in the main process, not in xterm, because attention is flagged for exactly
the workspaces whose xterm view this phase disposes. And the instruction here to stop the ptys at
quit was wrong — doing so aborts the app in a race with Electron's environment teardown; Steward
lets the children die with the process, and StewardX now does too, with the reaping measured
rather than assumed.


**Goal:** StewardX becomes usable for a full working day.

**Replaces:** `Steward/Terminal/*` (all six files), `Steward/Views/SplitView.swift`, `Steward/Focus/PaneFocus.swift`.

**Adds:** `node-pty` (pinned exactly, no caret), `@xterm/xterm`, `@xterm/addon-fit`, and `@electron/rebuild` as a dev dependency.

**Scope:**
- `node-pty` in the main process, pinned to an exact version. **First step of this phase**
  is the native build, before any feature work:

  ```bash
  npm i -E node-pty
  npm i -E -D @electron/rebuild
  npm pkg set scripts.postinstall="electron-rebuild -f -w node-pty"
  npx electron-rebuild -f -w node-pty
  ```

  Then import it in the main process and open one pty. Do not skip the rebuild on the
  theory that `node-pty` is N-API and so ABI-stable — this plan said that in an earlier
  draft and it was wrong. emdash ships `node-pty` 1.1.0 *and* `@electron/rebuild` 4.0.1
  in production. `node-pty` also compiles from source, so the Xcode command line tools
  must be present.
- **Keep the pty behind a seam.** The renderer talks to a `Session` interface over the
  preload bridge — `write`, `resize`, `onData`, `onExit`, `dispose` — never to `node-pty`
  directly. Steward keeps the real Claude Code TUI on purpose, but emdash already calls
  its own pty path *legacy* and drives agents over ACP instead. We are not following, and
  this seam is what keeps it cheap to reconsider. It costs one interface today.
- Two panes per workspace: one auto-running `claude`, one free login shell, both rooted at the workspace path.
- xterm.js in the renderer, `@xterm/addon-fit` for sizing. Mouse reporting **on** — one of the two reasons for the rewrite. Skip `addon-webgl` until the canvas renderer is measured and found wanting.
- Session lifecycle keyed by workspace id, matching `TerminalSessionManager`: sessions survive workspace switches, and a workspace is "running" when a pane is alive.
- Claude session pinning, ported from `ClaudeSpaceStore`: the `--settings` hook file under `~/.config/stewardx/claude-sessions/`, `STEWARDX_SPACE_ID`, per-space `live-session` sidecars, `--resume` / `--session-id`.
- **Memory:** keep the pty for every running workspace, but dispose the xterm view of a workspace you are not looking at and rebuild it from `node-pty`'s buffered output on return. Do this in this phase, not later — retrofitting it after the UI settles is harder.

**Tests:** Vitest for the hook settings string, the space-id resolution, and the session lifecycle. **End-to-end, and non-negotiable:** open a workspace, send a click into a mouse-tracking program in the terminal, and assert it responded. That is one of the two faults the rewrite exists to fix; it does not get merged on a hand-wave.

**Acceptance:** pick a workspace, talk to Claude in the left pane, run `git status` in the right one, switch workspaces and come back to both still live. Drive a Claude Code menu with the **mouse** — the thing Steward cannot do.

---

## Phase 3: Files — browser, Monaco, tabs — COMPLETE

**Done** in `docs/superpowers/plans/2026-09-10-stewardx-phase-3-files.md` (commits
1f65ee3..7618646). Four things that plan records against this one. Monaco 0.56's `editor.api.js`
registers no languages at all, so every file rendered as plain text until the whole
`basic-languages` contribution was imported by hand — 461 kB, and no dependency spent. A buffer is
keyed by `monaco.Uri.file(path).with({ query: workspaceID })`, because Monaco keys its model
registry on `toString()` while resolving language from `fsPath`, which ignores the query: two
workspaces on one folder therefore get independent buffers and independent dirty state, and plain
worktrees reach that case. Bracket matching cannot be observed from a hidden window — Monaco skips
recomputing it without widget focus — so the real-window e2e suite is the only place the third of
Steward's three editor workarounds is proven gone. And the renderer never expands `~`: main does it
once where workspaces cross the bridge, with `displayPath` carrying the stored spelling for the one
label that shows a path.

**Detailed plan** (deleted at the close; in `git log`): `docs/superpowers/plans/2026-09-10-stewardx-phase-3-files.md`. It makes four scope
rulings against the "Replaces" list below, because that list names files this section's own Scope and
Acceptance never mention:

1. **`BrowserPane` is deferred** — it is a `WKWebView` with an address bar, a per-workspace default
   URL, and the pinned Pull Request tab. It shares the viewer column with the files and nothing else,
   and it carries its own security surface. **Moved to Phase 7**, which already owns the pull-request
   detection that feeds its second tab. It must land before Phase 11.
2. **`WorkspaceFileEnumerator` moves to Phase 5**, with the ⌘K command palette that is its only
   caller. The file tree never touches it.
3. **Create, rename, move to trash, and drag-to-move move to Phase 5**, with
   `Steward/Services/FileOperations.swift`, which Phase 5 already lists. Phase 3 ships a read-only
   tree. Copy Path / Copy Relative Path / Copy Name stay in Phase 3 — they are `FilePathFormatter`.
4. **Monaco ships without its language workers.** Steward has no language service, and Monaco's
   syntax colouring runs on the main thread.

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

**Tests:** an end-to-end test that opens a file with a 500-character line, word-wrap off, scrolls right, and asserts the last character is visible. #69 is the other fault the rewrite exists to fix, so it is proven, not asserted.

---

## Phase 4: Git — changed files and diff — COMPLETE

**Done** in `docs/superpowers/plans/2026-09-10-stewardx-phase-4-git.md` (the commit chain from
13a4bb0, the phase plan, to the end-to-end suite that closes it). Three things that plan records against this one. A diff is **two full texts**,
never git's patch (ruling P4-R1): Monaco is handed the before and after and computes the diff, the
line numbering and the intra-line highlight itself, which is what makes folding possible at all and
is why `WordDiff`, `DiffHighlightProvider`, `DiffLineNumbers` and `DiffGutterView` have no
counterpart here. A diff tab differs from a file tab by a **url scheme**, not by a new field (ruling
P4-R2): `stewardx-diff:staged:<path>`, so a file's staged diff, its unstaged diff and the file
itself are three tabs with no enum in the key. And **folding is on in the diff, but not for free** —
Monaco's diff editor overwrites `folding` with `false` on both sub-editors
(`diffEditorEditors._adjustOptionsForSubEditor`), unconditionally and with no option to say
otherwise, so the constructor option never reaches them. `DiffEditorView.enableFolding` sets it on
the sub-editors instead and re-applies it after every `updateOptions` on the diff editor, which is
what re-runs that adjustment. The e2e suite drives Monaco's own gutter control in a real window; the
acceptance criterion holds.

One scope ruling against the "Replaces" list below:

1. **Rename Branch moves to Phase 6** (ruling P4-R3). `Steward/Views/RenameBranchSheet.swift` is
   listed here, but it renames a *worktree's* branch and needs the worktree row and the branch
   detector that Phase 6 owns. Phase 4 ships the branch header with fetch, pull and push, and
   nothing that renames.

**Replaces:** `Steward/Git/` except the worktree files — so `GitProcess`, `GitStatusReader`, `GitStatusParser`, `GitFileStatus`, `GitDiffReader`, `DiffSource`, `WordDiff`, `GitStageService`, `GitSyncService`, `GitRepositoryDetector`, `ChangedFilesView`, `DiffLineNumbers`, `DiffHighlightProvider`, `GenerationalRefresh`, `GitActionError`. `Steward/Views/RenameBranchSheet.swift` moves to Phase 6 (ruling P4-R3).

**Adds:** nothing. `child_process` runs git; Monaco's diff editor is already installed.

**Scope:** the changed-files pane, staging and unstaging, Monaco's diff editor in place of `DiffPane`, branch menu with fetch/pull/push, generational refresh so a slow git call cannot overwrite a newer result.

**Acceptance:** the changed-files pane and diffs match Steward's, and the diff view is Monaco's — with folding, which Steward's `DiffPane` had to disable.

---

## Phase 5: Workspace management — StewardX starts writing — COMPLETE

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

## Phase 6: Worktrees — COMPLETE

**Replaces:** `GitWorktreeService`, `WorktreeCoordinator`, `WorktreeBranchDetector`, `WorktreeBranchWatcher`, `AutoPullCoordinator`, `GitPullService`, `Steward/Models/WorktreeName.swift`, `WorktreeNameGenerator.swift`, `NewWorktreeSource.swift`, `Steward/Views/NewWorktreeSheet.swift`, `ArchivedWorktreesView.swift`. **Also carries `Steward/Views/RenameBranchSheet.swift`**, deferred from Phase 4 (ruling P4-R3): it renames a worktree's branch, so it needs the worktree row and `WorktreeBranchDetector` this phase owns.

**Detailed plan** (deleted at the close; in `git log`): `docs/superpowers/plans/2026-09-14-stewardx-phase-6-worktrees.md`.

**Scope:** git worktrees and plain worktrees, the New Worktree sheet, the folder row for non-git workspaces, ⇧-click quick create, archive with its dirty check and the one-week purge, auto-pull, Rename Branch. Read the README's plain-worktree section as the specification; it is precise and current.

That plan makes two scope rulings against this section. **The sheet ships three tabs — Blank, Existing, Prompt — not six** (ruling P6-R1): the Issue, Pull Request and Linear tabs are pickers over data Phase 7 fetches, and shipping them here would pull `gh`, the Fizzy CLI, the Linear API and a Keychain equivalent forward into a phase whose subject is git worktrees. **PR worktree checkout goes with them** (P6-R2) — it is `git worktree add --detach` plus `gh pr checkout`, and the `gh` half needs the `ghCommand` setting P5-R25 deferred. It also restores what P5-R20 deferred: the disk-touching permanent delete and the one-week purge (P6-R3), which Phase 5 had no `git worktree remove` to balance.

**Acceptance:** create a git worktree and a plain worktree; the plain one's Claude pane resumes its own conversation and not its parent's.

---

## Phase 7: Integrations — GitHub, Fizzy, Linear — COMPLETE

**Also carries `Steward/Files/BrowserPane.swift`**, deferred from Phase 3 (see that section). The
in-column web browser and the pinned Pull Request tab: an Electron `<webview>` or `WebContentsView`,
the address normalisation rules, the User Agent and viewport presets, and the two kinds of load
failure. Phase 7 already owns the pull-request detection the second tab is seeded from.

**Detailed plan** (deleted at the close; in `git log`): `docs/superpowers/plans/2026-09-16-stewardx-phase-7-integrations.md`.

**Replaces:** `Steward/GitHub/`, `Steward/Fizzy/`, `Steward/Linear/`, `Steward/Issues/`, `Steward/Views/RemoteListPane.swift`, `Steward/Services/LoginShellCLI.swift`, `ProcessRunner.swift`, `ShellQuoting.swift`.

**Adds:** nothing. `gh` and `fizzy` are subprocesses; Linear is one `fetch` call, which is in Node.

**Scope:** one CLI runner that every `gh` and `fizzy` call goes through — the rule the README sets, and the reason remote workspaces do not mix accounts. Issues pane, PRs pane, cards pane, CI status, per-worktree PR detection, PR badges. Linear's API key moves from Keychain to Electron `safeStorage`.

**Acceptance:** every pane shows what Steward's shows, and a token from the wrong account never appears.
Proved by the one-spawn-site unit test, the reader's remote prefix test, and `e2e/acceptance.spec.ts`
against the real `gh`. The Cards half of that spec was deleted: it needed a board id with an open
card, so it failed on the id rather than on the pane, and the Fizzy reader uses the same runner.

---

## Phase 8: Markdown preview — COMPLETE

**Detailed plan** (deleted at the close; in `git log`): `docs/superpowers/plans/2026-09-17-stewardx-phase-8-markdown-preview.md`.

**Replaces:** `MarkdownHTML.swift`, `MarkdownPreviewPane.swift`, `MarkdownPreviewResources.swift`, `MarkdownPreviewContextMenu.swift`, `MarkdownLinkPaste.swift`, `MarkdownHighlightProvider.swift`, `MarkdownCompositeHighlightProvider.swift`, and the `cmark-gfm` dependency.

**Adds:** `markdown-it` and its GFM plugins — the only planned addition to the budget. It is what VS Code uses.

**Scope:** rendered into a sandboxed `<iframe>`. Carry over every rule from the README's markdown section — they were all earned:
- Raw HTML rendered, dangerous tags filtered, plus a `default-src 'none'; script-src 'none'` CSP. Two layers, as GitHub does.
- `img-src https:` so build badges render, and nothing else allowed out.
- Deny navigation by default; only a reader's click routes anywhere.
- A custom protocol handler for local images, serving **only** files under the workspace root and only up to a size cap. `![](../../../../etc/passwd)` must resolve to nothing.
- Selection across the whole document, ⌘A, ⌘C that puts HTML on the pasteboard.

**Acceptance:** port `MarkdownHTMLTests` and `MarkdownPreviewWebViewTests` to Vitest. End-to-end, in the real app: a document that tries `<meta http-equiv="refresh">` does not navigate the pane, and `![](../../../../etc/passwd)` renders nothing. The path-traversal and CSP tests must pass before this phase merges.

---

## Phase 9: Lifecycle — COMPLETE

**Detailed plan** (deleted at the close; in `git log`): `docs/superpowers/plans/2026-09-17-stewardx-phase-9-lifecycle.md`.

**Replaces:** `ActiveWorkspaceRestore.swift`, `WorkspaceEvictor.swift`, `IdleEvictionConfig.swift`, `AppQuitGuard.swift`, `AppRelauncher.swift`, `WorkspaceDeletionGuard.swift`, `Steward/Services/AsyncSemaphore.swift`, `Diag.swift`. `AsyncSemaphore` was already ported in Phase 7 (`semaphore.ts`). Two of these are dropped rather than ported: `AppRelauncher`'s `/bin/sh` wait loop, which `app.relaunch()` replaces (P9-R8), and `Diag.swift`, which measures a main-thread stall that cannot drop terminal frames in StewardX because xterm renders in the renderer (P9-R9).

**Scope:** remember and restore active workspaces, with the two rules from the README — saving is suspended while the restore walks its list, and a run that opens no session writes nothing. One workspace per second. Idle eviction, off by default. Quit and deletion guards.

**Acceptance:** quit with six workspaces running; relaunch brings back six.

---

## Phase 10: Remote workspaces (OrbStack) — COMPLETE

**Replaces:** `Steward/Services/RemoteShell.swift` and the remote paths through the CLI runner.

**Scope:** the remote-command prefix, path translation from the bridge path to the VM path, `<prefix> sh -c 'cd <vm-path> && exec …'` for panes, buttons, and every CLI call. The worktree symlink probe and its refusal message. The deliberate limits stay: no auto-pull, no plain worktrees, no auto-resume.

**Acceptance:** a remote workspace's `gh` calls hit the VM's account, not the Mac's.

**No phase plan was written, because there was nothing left to plan.** Phases 2 and 7 had already
built the scope above: `shared/remoteShell.ts` ported `RemoteShell` in Phase 2, and Phase 7's
one-runner rule carried the prefix to every `gh` and `fizzy` call. This phase was therefore a review
and a close, not a port. What it changed (`990758c`):

- `vmCommand` — the port of `RemoteShell.command`, "the one place that rule lives". Both the claude
  pane and the workspace command runner had grown their own copy of the bridge-path branch.
- The no-auto-resume rule moved into `claudeCommandLine`, instead of resting on
  `resolveClaudeCommand` declining a line whose first token is `orb` rather than `claude`. Same
  result, one home, and no sidecar written for a session nothing will read.
- `parseConfig` now refuses two configs that used to load and fail silently: a workspace that is both
  `plainWorktree` and remote, and a plain worktree whose parent is remote. The second is the one that
  mixes accounts — see the README section.

**Evidence, and its limit.** The unit tests cover the command lines and both refusals, and each was
checked by mutation. The acceptance criterion itself — a real `gh` call landing on the VM's account —
was verified by hand, in the running app, at the user's decision; there is no e2e spec for it. So this
phase closes on a human observation, not on a test that CI repeats. If remote workspaces break later,
no red test will say so.

---

## Phase 11: Cutover — COMPLETE

**Detailed plan** (deleted at the close; in `git log`): `docs/superpowers/plans/2026-09-18-stewardx-phase-11-cutover.md`. It settles the two questions
this section left open: `stewardx/` moves to the repo root, and the packaging and the deletion happen in one phase,
with the packaged app installed and used before the deletion lands (P11-R3).

**Adds:** `electron-builder`, for packaging only. It never ships in the app.

**Scope:**
- Package StewardX, signed with the same self-signed local certificate approach as the Swift app.
- Move `stewardx/` to the repo root, or leave it and delete the Swift tree around it — decide when we get there.
- Delete `Steward/`, `StewardTests/`, `StewardUITests/`, `Packages/`, `Tools/CrashTest/`, `project.yml`, `Steward.xcodeproj`, `build-and-run.sh`, `package.sh`.
- Rewrite `README.md` and `AGENTS.md` for one app. Delete the two known issues — Monaco fixed both.
- Keep `~/.config/steward/` untouched as the fallback.
- Tag the last Swift commit on `steward-native`.

**Acceptance:** `main` builds one app. `git log` on `steward-native` still builds the Swift one.

**Met.** `npm run ci` from the repo root — install, typecheck, build, unit tests, pty check, the full
Playwright suite — ran green, and a worktree of `steward-native-final` still holds `project.yml` and
`Steward/`. Unlike Phase 10, this one closes on a suite CI repeats.

**What it did.** `electron-builder` makes a `.app` and no disk image, signed with the Swift app's own
self-signed `Steward Local Signing` certificate — macOS keys its TCC grants to the signature, so an
ad-hoc one would re-prompt on every build. Three settings the build fails without: `node-pty` leaves
the asar archive, because `dlopen` cannot read a `.node` out of one; the hardened runtime gets
entitlements for V8's executable memory and `disable-library-validation` for that same `.node`; and
`timestamp: none`, because a trusted timestamp needs Apple's server and only earns its keep on a
signature that must outlive its certificate.

Then the tag, then the deletion of 386 files, then the move to the root, then the two documents. The
tag went on first so the snapshot does not depend on a branch nobody protects. The packaged app was
installed and used before the deletion landed (P11-R3).

**One thing the move broke, and it was a real one.** The unit suite hid this checkout from git by
setting `GIT_CEILING_DIRECTORIES` to the directory above Vitest's own, so a git call that lost its
`cwd` found no repository and failed instead of running `git clean -f -d` on the developer's work
tree. Vitest's directory became the repo root, where a ceiling cannot help — git reads the current
directory before it walks up. `test/unit/chdirToHomeSink.ts` stands every worker in the `HOME` sink
instead. Removing it turns the guard test red.

**The tests were regrouped** in the same phase: `test/unit/` and `test/e2e/`, where two top-level
directories used to sit, one named for its kind and one for its tool.

---

## Self-review notes

- **Coverage.** Every directory under `Steward/` appears in exactly one phase. `Steward/Assets.xcassets` is replaced by StewardX's own icon in Phase 0 and 11. `Tools/GenerateAppIcon.swift` has no counterpart and is dropped.
- **Ordering.** Phase 2 before Phase 3 is deliberate: terminals alone make the app usable, and a rewrite that is not usable early does not get finished.
- **The one-way door.** Phase 5 forks the config. Before it, going back to Steward costs nothing. After it, the two configs drift. Do not merge Phase 5 until Phases 1 to 4 have been used for real work for a week.
- **The shipped budget holds.** Phase 0 ships 1 package, Phase 2 adds 3, Phase 3 adds 1, Phase 8 adds `markdown-it` and `markdown-it-footnote` — five, then seven. Every other phase adds none. Test and build tooling is counted separately and not rationed; Phase 2 adds `@electron/rebuild` to it.
- **The two faults that justify the rewrite are both proven by an end-to-end test**, in Phase 2 (terminal mouse) and Phase 3 (issue #69). Neither phase merges on a hand-wave. Phase 4 adds the third of Steward's editor workarounds to that list: folding, proven in the diff pane's own gutter.
