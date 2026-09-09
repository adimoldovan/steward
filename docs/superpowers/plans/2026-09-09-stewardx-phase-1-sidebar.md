# StewardX Phase 1: Workspaces and the sidebar (read-only)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to
> implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** StewardX's sidebar lists your real workspaces, with groups, worktrees, selection, and
the two keyboard commands that move the selection. Nothing is written to disk except which
groups are folded shut.

**Parent plan:** `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md`, Phase 1.
**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`.
**Source survey:** `.superpowers/sdd/2026-09-08-stewardx-rewrite/phase-1-swift-survey.md`.
The survey is the authority on what the Swift code does. This plan says what to build; the
survey says how the behaviour must read. Where they disagree, the survey wins, because it was
taken from the source.

## Global Constraints

Every constraint in the parent plan still binds. These are the ones Phase 1 tests:

- **No new shipped dependency.** The count stays at one (`@vscode/codicons`). No JSON5 parser,
  no UI framework, no icon package.
- **The renderer cannot touch the file system.** The preload is sandboxed and cannot
  `require('node:fs')`. Every read and write goes through `ipcMain.handle` in the main process
  and a typed method on `window.stewardx`.
- **Never write to `~/.config/steward/`.** Phase 1 reads it and nothing else. The folded-group
  record is written under `~/.config/stewardx/`.
- **All UI is built from `h()` and `View`** in `src/renderer/dom.ts`.
- **TypeScript `strict`.** No `any` survives review.
- **`npm test` stays safe to run unattended.** Only `npm run test:e2e` opens a window, and an
  agent runs it only when asked.
- Both apps stay buildable and launchable after every commit.

## Decisions taken before the plan was written

The survey corrected the parent plan twice, and three further questions had no answer in either
document. The rulings are recorded in the ledger as P1 to P6. In short:

1. **The keyboard commands are ⌃⌘[ and ⌃⌘]**, "Previous Workspace" and "Next Workspace". The
   parent plan's "⌘1..9 selection" does not exist in Steward; ⌘1 to ⌘3 focus *panes* inside one
   window and belong to a later phase.
2. **Decoding is all-or-nothing.** The parent plan asked for lenient decoding. Steward has none
   for this file: one bad workspace fails the whole load, shows an error, and leaves the last
   good list in memory. Phase 1 copies that.
3. **`SidebarTypeSelect` is not ported.** It swallows keystrokes so an AppKit table's
   type-select never fires. The DOM has no such behaviour to suppress.
4. **`SidebarDrop.resolve` is not ported.** Dragging a row rewrites `workspaces.json`, and this
   phase is read-only.
5. **The shortcuts are a renderer `keydown` listener**, not an Electron menu.
6. **JSON5 support is a small pre-pass**, not a dependency: strip `//` and `/* */` comments and
   trailing commas outside string literals, then `JSON.parse`. Single-quoted strings and
   unquoted keys are not supported and produce the load error.

## Architecture

Three layers, and the boundary between them is the point of the phase.

```
src/shared/      pure TypeScript, no electron import, no DOM
                 config decoding, grouping, flattening, navigation, labels, filter
                     |
src/main/        node: reads the two config directories, owns every ipcMain.handle
                     |  (IPC)
src/preload/     the typed bridge; adds two namespaces to window.stewardx
                     |
src/renderer/    the sidebar built from h() and View
```

`src/shared/` is new in this phase and is where the ported Swift logic lives. It imports
nothing from `electron` and touches no `document`, so both Vitest projects can load it and the
tests that matter run in the fast `node` project. This is the rule that keeps the ported logic
testable: **if a function needs `electron` or `document`, it does not belong in `src/shared/`.**

The renderer holds all sidebar state in one object and rebuilds the row list when it changes.
A few hundred rows is not enough work to justify anything else. Measure before writing a
virtualised list.

## Files

**Create:**
- `stewardx/src/shared/workspace.ts` — the `Workspace` type and field defaults
- `stewardx/src/shared/decodeConfig.ts` — the JSON5 pre-pass and `decodeWorkspaceFile()`
- `stewardx/src/shared/grouping.ts` — sections, display order, group names, folded-group state
- `stewardx/src/shared/sidebarItems.ts` — the `SidebarItem` union and the flattening
- `stewardx/src/shared/navigation.ts` — `neighbor()`
- `stewardx/src/shared/worktreeLabels.ts` — `worktreeLabels()`
- `stewardx/src/shared/activeFilter.ts` — `visible()`
- `stewardx/src/shared/status.ts` — `nameStyle()`
- `stewardx/src/main/configStore.ts` — reads `workspaces.json`, reads and writes the UI-state file
- `stewardx/src/main/ipc.ts` — every `ipcMain.handle` in one place
- `stewardx/src/renderer/sidebar.ts` — the sidebar `View`
- `stewardx/src/renderer/sidebarRows.ts` — the group header, workspace, and worktree row views
- `stewardx/src/renderer/sidebar.css`
- `stewardx/test/shared/*.test.ts` — one file per shared module
- `stewardx/test/main/configStore.test.ts`
- `stewardx/test/renderer/sidebar.test.ts`, `stewardx/test/renderer/sidebarRows.test.ts`
- `stewardx/e2e/fixtures/workspaces.json`
- `stewardx/e2e/sidebar.spec.ts`

**Modify:**
- `stewardx/src/main/paths.ts` — add the fixture override
- `stewardx/src/main/main.ts` — register the IPC handlers
- `stewardx/src/preload/preload.ts` — expose the two new namespaces
- `stewardx/src/renderer/main.ts` — mount the sidebar and the empty detail pane
- `stewardx/src/renderer/index.html` — drop `'unsafe-inline'` from `style-src`
- `stewardx/src/renderer/theme.css` — the tokens the sidebar needs
- `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md` — tick Phase 1

## Interfaces this phase produces

Later phases build on these, so the names are part of the deliverable:

```ts
// src/shared/workspace.ts
export interface Workspace {
  id: string
  name: string
  path: string
  parentID: string | null
  group: string | null
  archivedAt: string | number | null   // Swift's plain JSONEncoder writes a Date as a bare
                                       // number. Phase 1 needs only presence, not the value.
  plainWorktree: boolean               // absent reads as false; picks the worktree row's glyph
  // Phase 1 reads no other field. Add fields as the phase that needs them arrives.
}

// src/shared/decodeConfig.ts
export type DecodeResult =
  | { ok: true; workspaces: Workspace[] }
  | { ok: false; error: string }
export function decodeWorkspaceFile(text: string, path: string): DecodeResult

// src/main/configStore.ts — the decode result plus what only the main process can answer
export type ReadResult =
  | { ok: true; workspaces: Workspace[]; gitRepoIDs: string[] }
  | { ok: false; error: string }

// src/shared/sidebarItems.ts
export type SidebarItem =
  | { kind: 'group'; name: string; count: number; needsAttention: boolean; firstRootID: string; id: string }
  | { kind: 'workspace'; workspace: Workspace; id: string }
  | { kind: 'worktree'; workspace: Workspace; id: string }

// window.stewardx, added by the preload
interface StewardXApi {
  versions: { electron: string; node: string; chrome: string }
  workspaces: { read(): Promise<ReadResult> }
  uiState: {
    collapsedGroups(): Promise<string[]>
    setCollapsedGroups(names: string[]): Promise<void>
  }
}
```

---

## Task 1: The ported logic in `src/shared/`

**Goal:** every rule the sidebar obeys, as pure functions with tests, before any of it is drawn.

This is the largest task and the one the rest depends on. It is also the safest, because
nothing in it can open a window or touch a disk.

**Read first:** sections 1 to 7 and 9 of the survey. They hold the exact rules, the exact
strings, and the list of Swift test cases to translate. Copy the values from the survey
verbatim; do not restate them from memory.

- [x] **Step 1: `workspace.ts`.** The interface above, plus `resolvedGroup(w)`: trim the group,
      flatten interior newlines to spaces, return `null` for blank. Plus `isArchived(w)`.
      Plus `expandTilde(path, home)` — a leading `~` becomes the home directory, and nothing
      else is touched. It takes the home directory as an argument so it stays pure.
      Plus the two functions that split a flat list into a tree: `rootWorkspaces(list)` returns
      the workspaces with no `parentID` **plus any whose `parentID` names no workspace in the
      list, or names itself** — Steward surfaces an orphan as a root rather than hiding it —
      in file order, and `worktreesOf(list, rootID)` returns
      the workspaces whose `parentID` is `rootID`, in file order, **excluding archived ones**
      (survey section 1). Every later function takes the list through these two; nothing else
      reads `parentID`.

- [x] **Step 2: `decodeConfig.ts`.** Write the JSON5 pre-pass first, with its own tests, because
      it is the part most likely to be wrong: a comment marker inside a string literal must
      survive, and an escaped quote must not end a string. Then `decodeWorkspaceFile()`, which
      applies the pre-pass, calls `JSON.parse`, checks that `workspaces` is an array, checks
      that `id`, `name`, and `path` are present strings on every element, rejects a duplicate
      `id` with the message from the survey, and fills the defaults. Empty or whitespace-only
      text decodes to an empty list, not an error. Every failure returns
      `{ ok: false, error }` with the message text the survey records.

- [x] **Step 3: `grouping.ts`.** `sections()`, `displayOrder()`, `names()`,
      `collapsedNames()`, and `togglingCollapse()`, following section 3 of the survey step for
      step. The folded-group record is stored as an array of names in this phase — the newline
      joining was a `UserDefaults` limitation and a JSON file has no such limit — but the
      pruning and sorting behaviour is kept.

- [x] **Step 4: `activeFilter.ts` and `status.ts`.** `visible()` from section 7 and
      `nameStyle()` from section 8. `nameStyle()` returns `'attention' | 'running' | 'idle'`
      and takes the two id sets as arguments. Phase 1 always passes empty sets, so every row
      reads `idle`; Phase 2 fills them without changing the signature.

- [x] **Step 5: `worktreeLabels.ts`.** Section 6, ported whole with all sixteen of its test
      cases. The sidebar calls it with `branch` and every pull-request field null, so only
      `primary` is populated in this phase, but the function is complete and Phase 4 needs it.

- [x] **Step 6: `navigation.ts`.** `neighbor(selection, ids, direction)` from section 5,
      including both wrap directions, the entry-from-the-near-end rule for an unknown
      selection, and the single-row case that returns null.

- [x] **Step 7: `sidebarItems.ts`.** `buildSidebarItems()` and `selectableRowIDs()`, following
      section 4 step for step: the active filter runs first, grouping runs on the *filtered*
      roots, a group with no visible member emits no header, a collapsed group still emits the
      member that holds the selection, and the group id is `steward.group:<name>`.

**Tests:** translate the Swift cases the survey lists for `WorkspaceStore` (load and decode
only), `Workspace`, `WorkspaceGrouping`, `WorkspaceSidebarNavigation`, `WorktreeLabels`, and
`ActiveWorkspaceFilter` — about sixty cases. `SidebarTypeSelect` and `SidebarDrop` are not
ported, per the rulings. `sidebarItems.ts` has no Swift test file, so write its tests from
section 4: at least one per numbered rule in that section.

Follow TDD. Write the test, watch it fail, then write the code.

**Verify:** `npm test` and `npm run typecheck` both pass. Do not run `npm run test:e2e`.

**Commit:** "StewardX Phase 1: port the sidebar's logic".

---

## Task 2: Reading the config from the main process

**Goal:** the renderer can ask for the workspace list and for the folded-group record, and can
save the second one.

- [x] **Step 1: the fixture override in `paths.ts`.** `stewardConfigDir()` returns
      `process.env.STEWARDX_STEWARD_CONFIG_DIR` when that variable is set and non-empty, and
      `~/.config/steward` otherwise. `configDir()` gets the same treatment with
      `STEWARDX_CONFIG_DIR`. The end-to-end test needs both: one to point at a fixture, the
      other to keep the test's writes out of the real directory. Add a test for each.

- [x] **Step 2: `configStore.ts`.** Three functions:
      `readWorkspaces()` reads `<stewardConfigDir()>/workspaces.json` and returns
      `decodeWorkspaceFile()`'s result; a missing file returns an empty list, not an error.
      On success it adds `gitRepoIDs: string[]` — the ids whose expanded path holds a `.git`
      entry. The renderer cannot ask the file system itself, and the git badge on a workspace
      row needs the answer. The derived field is returned beside the workspaces rather than
      inside them, so the `Workspace` type stays a faithful decode of the file.
      `readCollapsedGroups()` reads `<configDir()>/sidebar-state.json` and returns the stored
      names, or an empty array when the file is missing or unreadable — a corrupt UI-state file
      must never stop the app from starting.
      `writeCollapsedGroups(names)` creates `configDir()` if needed and writes the file.
      Use `node:fs/promises`. Every path comes from `paths.ts`; no function builds its own.

- [x] **Step 3: `ipc.ts`.** `registerHandlers()` registers `workspaces:read`,
      `uiState:collapsedGroups`, and `uiState:setCollapsedGroups` against the three functions.
      `main.ts` calls it once, before the window is created.

- [x] **Step 4: the preload surface.** Add `workspaces` and `uiState` to the object in
      `preload.ts`, each method a thin `ipcRenderer.invoke`. The exported `StewardXApi` type
      widens on its own, so the renderer needs no new import.

**Tests:** `test/main/configStore.test.ts` drives the three functions against a temporary
directory, with `STEWARDX_STEWARD_CONFIG_DIR` and `STEWARDX_CONFIG_DIR` pointed at it. Cover:
a good file, a missing file, a malformed file, a corrupt UI-state file, and a write followed by
a read. The test must assert that nothing under the real `~/.config/steward` is written — the
simplest guard is that `writeCollapsedGroups` resolves its path through `configDir()` and the
test asserts the written path.

**Verify:** `npm test` and `npm run typecheck` pass.

**Commit:** "StewardX Phase 1: read Steward's config over IPC".

---

## Task 3: The sidebar

**Goal:** the rows are on screen, they look like Steward's, and clicking one selects it.

**Read first:** section 8 of the survey for the row anatomy. Much of what it describes needs
state this phase does not have — running and attention ids, pull-request numbers, continuous
integration dots, archive and add-worktree buttons, work-status glyphs. **None of that is in
scope.** Phase 1 draws what the config alone can fill:

| Row | Phase 1 draws |
|---|---|
| Group header | chevron (rotated when open), `name (count)`, click toggles |
| Workspace | name, path below in the caption style, git badge when the id is in `gitRepoIDs` |
| Worktree | leading glyph (`plainWorktree` picks it), then the `primary` line from `worktreeLabels()` |

The three name styles from `status.ts` are applied as CSS classes even though every row is
`idle` in this phase. The class is the seam Phase 2 needs.

- [x] **Step 1: layout.** `src/renderer/main.ts` builds a two-column grid: the sidebar at a
      fixed width with `--vscode-sideBar-background` and a right border, and an empty detail
      pane that shows the selected workspace's name and nothing else. Delete the placeholder
      view.

- [x] **Step 2: `sidebarRows.ts`.** One `View` factory per row kind, each taking its
      `SidebarItem` and the callbacks it needs. Use codicons: `chevron-right` for a folded
      group header, `chevron-down` for an open one, `git-branch` for a git-backed worktree,
      `files` for a plain one, `source-control` for the git badge on a workspace row. Steward's
      SF Symbols have no exact codicon match; these are the nearest, and the survey's
      symbol table says what each one means.

- [x] **Step 3: `sidebar.ts`.** The sidebar `View`. It holds the workspace list, the selection,
      and the folded groups; it calls `buildSidebarItems()` and rebuilds its rows whenever any
      of the three changes. It loads the workspaces and the folded groups through
      `window.stewardx` on construction, and saves the folded groups on every toggle.
      A load error renders an error banner above the list, with the message from the decode
      result, and the previously loaded rows stay on screen underneath it.
      `dispose()` removes every listener the view added, including the one from Task 4.

- [x] **Step 4: `sidebar.css`, and the content security policy.** Row heights, the caption
      style, the three name-style classes, the selection background from
      `--vscode-list-activeSelectionBackground`, and the hover background. Add whatever
      `--vscode-*` tokens are missing to `theme.css`. When no inline `style` attribute is left
      in the renderer, remove `'unsafe-inline'` from `style-src` in `index.html` — Ruling R10
      of Phase 0 deferred that to this phase.

**Tests:** `test/renderer/` under happy-dom. Test the row views directly: a group header shows
its count and flips its chevron, a workspace row shows the name and path, a worktree row shows
the label, and each row carries the class its name style asks for. Test the sidebar view with a
stub `window.stewardx`: it renders the expected rows for a fixture list, a click selects, a
group header click folds and calls the save method, and a failed load renders the banner.

**Verify:** `npm test` and `npm run typecheck` pass.

**Commit:** "StewardX Phase 1: draw the workspace sidebar".

---

## Task 4: The keyboard commands and the end-to-end test

**Goal:** ⌃⌘[ and ⌃⌘] move the selection, and a launched window proves the row order.

- [x] **Step 1: the listener.** The sidebar view adds a `keydown` listener on `window` that
      matches `event.ctrlKey && event.metaKey` with `event.key` of `[` or `]`, calls
      `neighbor()` over `selectableRowIDs()`, sets the selection, calls `preventDefault()`, and
      scrolls the new row into view. `dispose()` removes it. A null result from `neighbor()`
      changes nothing.

- [x] **Step 2: the fixture.** `e2e/fixtures/workspaces.json`, hand-written, covering the cases
      the order has to get right: two groups whose members are interleaved in the file, an
      ungrouped workspace between them, a workspace with two worktrees, and an archived
      worktree that must not appear. No real path from the user's machine.

- [x] **Step 3: `e2e/sidebar.spec.ts`.** Launch with `STEWARDX_STEWARD_CONFIG_DIR` pointed at
      the fixture directory and `STEWARDX_CONFIG_DIR` pointed at a temporary directory, then
      assert the full rendered row order and nesting, that the archived worktree is absent,
      that clicking a row changes the detail pane, and that ⌃⌘] moves the selection to the next
      row. Wrap the assertions in `try { … } finally { await app.close() }`, as
      `e2e/launch.spec.ts` does.

**Verify:** `npm test` and `npm run typecheck` pass. Run `npm run test:e2e` **once** — this
task's whole purpose is the end-to-end assertion, so the single window it opens is authorised.
Do not run it repeatedly; use the unit tests for iteration.

**Commit:** "StewardX Phase 1: keyboard navigation and the sidebar end-to-end test".

---

## Acceptance

- `./stewardx/run.sh` opens a window whose sidebar lists the real workspaces, in Steward's
  order, with the same groups and the same worktree nesting.
- Folding a group survives a restart.
- ⌃⌘[ and ⌃⌘] step the selection and wrap at both ends.
- `~/.config/steward/` is unchanged after a run. `~/.config/stewardx/sidebar-state.json` is the
  only file written.
- Steward still builds and runs.
- `cd stewardx && npm test` passes and opens no window.

## What Phase 1 deliberately leaves out

Say so in the report rather than building any of it: terminals and the running or attention
state, pull-request and continuous-integration decoration, the add-worktree and archive
buttons, the active-only filter toggle in the user interface (the function is ported and
tested, but nothing switches it on yet), drag reordering, the context menu, and every write to
`workspaces.json`.
