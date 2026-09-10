# StewardX Phase 3: Files — browser, Monaco, tabs

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to
> implement this plan task-by-task.

**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`
**Parent plan:** `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md` (Phase 3)
**Behaviour authority:** `.superpowers/sdd/2026-09-10-stewardx-phase-3-files/survey-browser.md`,
`survey-documents.md`, `survey-viewer.md` — three surveys of the frozen Swift app. When this plan and
a survey disagree about what Steward does, the survey is right about Steward and this plan is right
about what StewardX should do; say so in the ledger rather than picking silently.

**Goal:** browse and edit files without leaving StewardX. The window grows from two columns
(sidebar | terminals) to four (sidebar | file tree | file viewer | terminals), and the two faults
that justify the rewrite are both proven fixed — mouse reporting landed in Phase 2, and issue #69
(no horizontal scroll with word-wrap off) dies here.

## Global Constraints

These bind every task. A reviewer reads them as the attention lens.

- **Shipped dependency budget: five, and this phase spends the fifth.** `monaco-editor` and nothing
  else. Four are already spent (`@vscode/codicons`, `node-pty`, `@xterm/xterm`, `@xterm/addon-fit`).
  After this phase the budget is closed; `markdown-it` in Phase 8 needs the design doc changed first.
  Build and test tooling is not rationed.
- **No UI framework.** Hand-written DOM through `h()` and `View` in `src/renderer/dom.ts`. Monaco is
  an editor, not a framework: it owns the inside of one element and nothing else.
- **`npm test` (Vitest) must stay safe to run unattended.** `npm run test:e2e` launches the real app
  window. No task runs it unless this plan says that task may.
- TypeScript `strict: true`, `noUncheckedIndexedAccess: true`. No `any` that survives review.
- Renderer keeps `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. Every
  filesystem call goes through the typed preload bridge. The renderer never imports `node:fs`.
- **Never write to `~/.config/steward/`.** StewardX's own state goes under `~/.config/stewardx/`.
- Ported logic arrives with its translated tests in the same commit.
- Pin every dependency exactly (`npm i -E`).
- Both apps stay buildable and launchable at every commit. The Swift tree is not touched.
- Code comments explain non-obvious rationale only. No comment narrates the change or the diff.

## Architecture

### The window becomes four columns

Phase 2 left `src/renderer/main.ts` composing `SidebarView | WorkspacePanesView`, where
`WorkspacePanesView` is a vertical two-pane split of claude over shell. Steward's real layout
(`Steward/Views/WorkspaceView.swift:472-491`) is a horizontal split of three columns to the right of
the sidebar:

| column | min width | weight | this phase |
|---|---|---|---|
| file tree (+ changed files) | 180 | 1 | tree only; changed files is Phase 4 |
| file viewer (+ activity, issues) | 240 | 2 | viewer only; the rest is Phase 4/7 |
| terminals | 360 | 2 | unchanged from Phase 2 |

Column widths are remembered **per workspace** in Steward (issue #26). The left column can be hidden
entirely, app-wide and persisted.

`SplitterView` from Phase 2 takes exactly two children. Nest two of them rather than generalising it
to N panes: `split(tree, split(viewer, terminals))`. That is the smaller diff and the Phase 4 and
Phase 7 additions are vertical splits inside a column, not more columns.

### Monaco's worker route is measured, not assumed — Task 1

The renderer is loaded with `window.loadFile(...)`, so its origin is `file://`. Monaco wants a web
worker (`editor.worker`) and Chromium's rules for workers on a `file://` origin are the single
largest unknown in this phase. Two candidate routes:

1. **Stay on `file://`.** Cheapest if it works. Verify a real `Worker` starts and the editor's
   worker-backed features answer.
2. **Serve the renderer from a custom scheme** (`protocol.handle` on an `app://` origin, registered
   as standard and secure, loaded with `loadURL`). A real origin makes workers, CSP, and later
   `fetch` behave like a normal page. This is what VS Code itself does (`vscode-file://`).

Task 1 decides between them **by measurement inside a real Electron process**, and leaves the
measurement behind as `npm run verify:monaco`, the counterpart of Phase 2's `npm run verify:pty`.
Phase 2 earned that pattern: a mutation of the byte route passed all 286 unit tests and failed
`verify:pty` alone. A unit test under happy-dom cannot see a worker fail to start.

### Where the filesystem lives

All of it in the main process, behind `window.stewardx.files`. The renderer receives plain data.

- Directory listing is **lazy**: one level per call, on expansion, never a recursive walk.
- Reading a file returns its text **or** a reason it cannot be shown (too large, binary, decode
  failure). The renderer never guesses from an extension what the main process already knows.
- The watcher is one `fs.watch(root, { recursive: true })` per open workspace, debounced, with an
  ignore list. Verified on this machine: recursive watch reports nested relative paths
  (`a/b/c/deep.txt`) on macOS, node 22.
- Writes are the only new privileged capability this phase adds. They are bounded to the workspace
  root — a path outside it is refused in the main process, not in the renderer.

### Interfaces this phase produces

Later phases build on these; name them exactly.

- `src/shared/filePath.ts` — pure path helpers: `relativeTo`, `displayName`, `isWithin`.
- `src/shared/fileTree.ts` — the tree model and its sort/filter rules, pure and unit-tested.
- `src/shared/fileTabs.ts` — tab list, activation, and close behaviour, pure and unit-tested.
- `src/main/fileSystem.ts` — the privileged read/write/list/watch implementation.
- `src/renderer/fileTree.ts`, `src/renderer/fileViewer.ts`, `src/renderer/editor.ts` — the views.
- `window.stewardx.files` — the bridge surface, typed in `src/preload/preload.ts`.

## Deliberately not in this phase

Named here so nobody quietly adds them, and so nobody thinks they were forgotten.

- **The in-column web browser** (`Steward/Files/BrowserPane.swift`, 706 lines — a `WKWebView` with an
  address bar, the per-workspace default URL, and the pinned Pull Request tab). The parent plan lists
  `BrowserPane` under Phase 3's "Replaces", but Phase 3's own Scope and Acceptance never mention a web
  browser: it shares the viewer column and nothing else. It is a self-contained feature with its own
  security surface (an Electron `<webview>` or `WebContentsView`), and folding it into a phase that is
  already a 4,700-line port plus a Monaco integration would put both at risk. **Ruling: defer, and
  schedule it explicitly** in the parent plan rather than let it fall off. It must land before Phase 11.
- **The command-palette file scan** (`Steward/Files/WorkspaceFileEnumerator.swift`, 351 lines — three
  tiers: `rg --files`, `git ls-files`, then a native walk). The parent plan lists it under Phase 3's
  "Replaces", but it feeds the ⌘K command palette and nothing else; the file tree does not call it,
  and the palette itself is Phase 5's (`CommandPaletteView.swift`, `CommandPaletteMatcher.swift`,
  line 719 of the parent plan). **Ruling: move it to Phase 5**, with its palette. Porting a search
  index here would leave it with no caller for two phases.
- **Every file mutation** — create, rename, move to trash, and drag-to-move. `FileBrowserView` owns
  those alerts, but the code they call, `Steward/Services/FileOperations.swift`, is listed under
  **Phase 5** in the parent plan (line 719). **Ruling: the mutations go with it.** Phase 3 ships a
  read-only tree. Copy Path / Copy Relative Path / Copy Name stay here, because they are
  `FilePathFormatter`, which is Phase 3's.
- The changed-files pane and the diff editor — Phase 4.
- The Activity pane and the issues/PRs row — Phase 7.
- Markdown preview — Phase 8. A `.md` file opens in the editor this phase.
- QuickLook. It has no counterpart and is not coming back.

---

## Tasks

Nine tasks. Each one commits, and each one leaves both apps buildable. Task N does not read this
document — it reads the brief cut from it, plus the survey sections the brief names.

---

### Task 1: Monaco, its worker, and `verify:monaco`

**Files:** `stewardx/package.json`, `stewardx/esbuild.mjs`, `stewardx/src/renderer/index.html`,
`stewardx/scripts/verify-monaco.mjs`, and whatever the chosen route needs in
`stewardx/src/main/main.ts`.

Install `monaco-editor` with `npm i -E monaco-editor` and nothing else. This spends the fifth and
last shipped dependency.

**The question this task answers by measurement:** can a Monaco web worker start in a renderer whose
origin is `file://`, under `sandbox: true` and the page's CSP? Try that route first — it is the
smaller diff. If a worker cannot start, move the renderer to a custom scheme: register a standard,
secure scheme before `app.whenReady()`, serve `out/renderer` from `protocol.handle`, and swap
`loadFile` for `loadURL`. Do not guess which route works; run both far enough to see.

Import Monaco from `monaco-editor/esm/vs/editor/editor.api.js` and give esbuild a second renderer
entry point for `monaco-editor/esm/vs/editor/editor.worker.js`. Wire `self.MonacoEnvironment` with a
`getWorker` that constructs that bundle. Language workers (TypeScript, JSON, CSS, HTML) are **not**
wanted: Steward has no language service, Monaco's syntax colouring is Monarch on the main thread, and
each language worker is another megabyte. `editor.worker` alone.

Widen the CSP only as far as a measured failure forces. Record in the report what you widened and
which observed failure forced it. `style-src 'unsafe-inline'` is already there for xterm; Monaco also
injects `<style>` elements, so it likely needs nothing new there.

**`npm run verify:monaco`** — a script under Electron, no window shown, the counterpart of
`verify:pty`. It must fail loudly if any of these regress:
1. The worker actually starts. Not "the promise resolved" — get an answer back from it.
2. `editor.getModel().getValue()` round-trips text set through `setValue`.
3. Folding works: fold a range and assert the hidden lines are hidden. Steward had to switch folding
   off; this is the assertion that StewardX did not inherit that.
4. `wordWrap: 'off'` on a 500-character line gives `getScrollWidth() > getLayoutInfo().contentWidth`.
   That is issue #69 stated as a number, checked in the cheapest place. The e2e test in Task 9 proves
   it again through the real UI.

Print one `verify:monaco ok — …` line per check, as `verify-pty.mjs` does.

**Report:** the route chosen and the evidence for it; **the renderer's final origin, stated
plainly** — Task 7 needs it to know whether a workspace file is same-origin; the CSP delta and what
forced it; the built bundle sizes of `out/renderer/main.js` and the worker.

**Acceptance:** `npm run verify:monaco` passes; `npm run build`, `npm run typecheck` and `npm test`
stay clean; the app still launches with the Phase 2 UI unchanged.

---

### Task 2: Pure path and tree rules

**Files:** `stewardx/src/shared/filePath.ts`, `stewardx/src/shared/fileTree.ts`, and their tests.
**Authority:** `survey-browser.md` §1 (FileNode), §4 (FileIcon), §5 (FilePathFormatter).

Pure functions only. No `node:fs`, no DOM. Everything here is unit-tested against the Swift tests the
survey lists, which are nearly all portable.

`filePath.ts`: `relativeTo(path, root)` returning `null` when the path is not under the root (the
sibling-prefix case, `proj` against `project-x`, must return `null`), `displayName(path)`,
`isWithin(path, root)`, and the copy-path text rules.

`fileTree.ts`:
- `DEFAULT_IGNORED_NAMES`, verbatim from the survey. Seventeen names; copy them, do not re-derive them.
- `compareEntries(a, b)`: directories before files, then a collator that is **numeric-aware and
  case-insensitive**. `Intl.Collator(undefined, { numeric: true, sensitivity: 'accent' })` — `'accent'`, not `'base'`:
  `localizedStandardCompare` ignores case but **not** diacritics, and `'base'` would sort `resume.txt`
  and `résumé.txt` as equal. The Swift
  test that pins this expects `["Apps", "src", "a.txt", "b.txt", "file2.txt", "file10.txt"]`;
  `localeCompare` with no options fails it twice over.
- `ancestorsToReveal(target, root)`, ported from `directoriesToReveal`, outermost first.
- The icon table: extension map, name map, extension wins over name, case-insensitive, generic
  fallback. Return codicon names — `@vscode/codicons` is already installed. Assert every name the
  table returns exists in the codicon CSS, which is the portable form of the Swift SF Symbol test.

**Do not** put the `children === null` versus `[]` distinction only in a comment. Model it in the
type: `null` means "a leaf, draw no triangle", `[]` means "a directory, loaded, empty". An unreadable
directory is `[]` and an empty one is `[]`; a file is `null`. Conflating them loses two behaviours at
once.

**Acceptance:** the ordering, ignore-set, reveal-chain, icon, and relative-path tests all pass;
`npm test` clean.

---

### Task 3: Pure tab model

**Files:** `stewardx/src/shared/fileTabs.ts`, `stewardx/src/shared/fileTabClose.ts`, and tests.
**Authority:** `survey-documents.md` §2 (FileTabs), §3 (FileTabCloser).

Also pure — a state machine over plain data, no DOM, no fs. This is where VS Code's preview-tab
semantics live, and they are subtler than they look.

`fileTabs.ts` — port `replacePreview`, `openInNewTab`, `pin`, `activate`, `close`, `activeURL`, the
disambiguating titles, and the persistence snapshot/restore. Behaviours the survey pins and the tests
must pin too:
- One preview tab at most, and a displaced preview is replaced **in place**, keeping its position.
- A file already open is activated, never duplicated, never re-ordered, never un-pinned.
- A dirty preview is pinned rather than dropped (the `keepingDisplaced` predicate).
- Closing a **non-active** tab leaves the active tab alone. Closing the active tab activates
  `min(index, length - 1)`.
- Titles: base name, and on a collision append `" — "` plus the parent directory name — em dash,
  spaces both sides, one level only.
- `restore` is a no-op when any tab is already open.

Drop `specialTab` (browser / pull request): both are deferred out of this phase. Leave no stub for
them — Phase 7 can add the field when it has a caller.

`fileTabClose.ts` — the close/confirm decision, headless: clean closes now, dirty asks, and the bulk
queue advances one prompt at a time with a re-check of dirtiness on each pop. Port the rules, not
SwiftUI's alert-dismissal workaround (`scheduleAdvanceBulk` exists to dodge a SwiftUI write ordering
that has no counterpart here). Keep the rule that a save failure leaves the tab open and dirty.

**Acceptance:** every behaviour above has a test that fails if the behaviour is removed; `npm test`
clean.

---

### Task 4: The privileged filesystem and its bridge

**Files:** `stewardx/src/main/fileSystem.ts`, `stewardx/src/main/ipc.ts`,
`stewardx/src/preload/preload.ts`, and tests under `test/main/`.
**Authority:** `survey-documents.md` §1 (classification, save, conflict), §5 (watcher);
`survey-browser.md` §1 (enumeration, symlinks).

Everything that touches the disk lives here. The renderer never imports `node:fs`.

`list(dirPath)` — one level, not recursive. Skip `DEFAULT_IGNORED_NAMES`. Return, per entry, its
path, name, and whether it is a directory. A directory symlink is browsable and is listed **through
the link path**, except when its resolved target equals a resolved ancestor, which makes it a leaf —
that is what stops `dirA/toB` ↔ `dirB/toA` from recursing. Resolve only for directories; a file needs
no `realpath`. An unreadable directory returns an empty list, not an error.

`read(filePath)` — the classifier, in this exact order, because the precedence is load-bearing:
1. stat; over `100 * 1024 * 1024` bytes → `tooLarge`, and **read nothing**;
2. read fails → `nonText`;
3. length over the cap after reading → `tooLarge`;
4. a zero byte in the first **8192** bytes → `nonText`;
5. not valid UTF-8 → `nonText` (no transcoding, no BOM handling);
6. otherwise `text`.
Steward sent every `nonText` file to QuickLook. StewardX has no QuickLook, so `nonText` carries the
extension so the renderer can pick an image, a PDF, or "Open externally" — see Task 7.

`write(filePath, text, { baseline, force })` — the baseline is what the conflict rule below compares
against, so it belongs in the signature. UTF-8, verbatim (no line-ending normalisation, no added trailing
newline, no BOM, no trimming), written to a temp file in the same directory and renamed. Before
writing, unless `force`, apply the conflict rule verbatim: given the disk text, the baseline, and the
pending text, it is a conflict only when disk differs from **both**. An unreadable or missing file on
disk is never a conflict. The Swift survey marks permission preservation across the atomic replace
`UNVERIFIED`; settle it here by `fchmod`-ing the temp file to the original's mode before the rename,
and test it with a `chmod 400` file.

**Path containment is a security boundary, not a convenience.** Every one of these refuses a path
that is not inside the workspace root, checked in the main process after resolving `..`, and the test
suite proves `../../etc/passwd` and an absolute path outside the root are both refused.

`watch(root)` — one `fs.watch(root, { recursive: true })`, verified on this machine to report nested
relative paths on macOS. Debounce **200 ms**, matching FSEvents' latency. Two signals, as Steward
has, and for its reason: a coarse "something changed" that the viewer re-stats on, and a "tree
changed" that fires only when a path is under the root, strictly beneath it, and not under an ignored
directory. Drop `.git/objects/` and `.git/subtree-cache/` churn using the survey's rule — first
`.git` component below the root, next component in the set — so a submodule's `.git/modules/…` is
kept.

Expose the watcher as start and stop, keyed by workspace id. Do **not** try to decide here when a
workspace opens or closes; the file tree in Task 5 is this phase's only consumer and it drives both
ends.

Add `window.stewardx.files` to the preload bridge with these, typed. `list` and `read` are `invoke`;
the change signals are events, like `terminals:data`.

**Acceptance:** unit tests over real temp directories cover the symlink cycles, the ignore set, the
classification order (including the all-zero-bytes file over the cap reading as `tooLarge`, not
`nonText`), the conflict truth table, mode preservation, the containment refusals, and the watcher's
two signals. `npm test` clean.

---

### Task 5: The file tree view

**Files:** `stewardx/src/renderer/fileTree.ts`, `stewardx/src/renderer/fileTree.css`, tests under
`test/renderer/`.
**Authority:** `survey-browser.md` §2 (rows, gestures), §3 (expansion).

Built from `h()` and `View`. Rows are 22 px, the name is 11 px, the layout is a flat list of rows
with an indent per depth — not nested containers, which is how the tree stays cheap to rebuild.

- Children load **on expand**, one level, and are cached. A directory shows a twisty only when it has
  at least one child; an empty directory is a leaf row.
- Expansion is per workspace, keyed by **the exact path string the listing produced**. Do not
  normalise or append a separator: the Swift survey records that a reconstructed parent path carries
  a trailing slash and silently toggles a folder nothing is watching. Expansion is in-memory and dies
  with the workspace, exactly as in Steward, which never persisted it.
- Single click selects and opens a **preview** tab. Double click **pins**. Both fire — that is the
  documented "open then promote" sequence, not a bug. Double click on a directory does nothing.
- A copy button appears on hover: plain click copies the workspace-relative path, Shift-click the
  absolute one, and the icon shows a checkmark for **1.2 s**.
- Context menu: Copy Path, Copy Relative Path, Copy Name, Reveal in Finder. The create, rename, and
  trash items are deferred with `FileOperations` — do not add disabled placeholders for them.
- On a tree-change signal, rebuild from the root and re-read lazily, keeping the expansion set.
  Steward throws the whole cached tree away on every tree change; match it. Patching individual nodes
  is a bigger change than this phase can justify, and the survey records why Steward gave it up.
- Empty root and unreadable root each get their own message.
- The tree owns the watcher's lifetime: start a watch when it shows a workspace, stop it when it
  tears down. A test must assert the stop happens, or a watcher leaks on every workspace switch.

The renderer receives listings over the bridge; it never stats anything itself.

**Acceptance:** happy-dom tests for row rendering, indent, twisty presence for empty versus non-empty
directories, expansion toggling by exact key, the single/double click distinction, and the copy
button's two modifiers. `npm test` clean.

---

### Task 6: Documents and the Monaco editor

**Files:** `stewardx/src/renderer/editor.ts`, `stewardx/src/renderer/documents.ts`, tests.
**Authority:** `survey-documents.md` §1; `survey-viewer.md` §2 (configuration), §5 (write path),
§6 (the workarounds that must **not** be carried over).

A document is one open file's buffer: its path, its Monaco model, the disk baseline it is compared
against, and its saved view state. Identity is the path. Dirty is a whole-string comparison against
the baseline — no hash, no mtime — and a document is never dirty while it is loading or when it is
not text.

Monaco configuration. Steward's editor settings are in `survey-viewer.md` §2, with its inherited
defaults spelled out. Match the ones that are real choices and let Monaco's defaults stand elsewhere:
`fontFamily` SF Mono at `fontSize: 12`, `lineHeight` 1.2×, `tabSize: 4`, `insertSpaces: true`,
`wordWrap` from a persisted app-wide setting defaulting to **off** — add that setting to
`configStore.ts` and the bridge in this task, since this is the task that reads it; the menu item
that toggles it is Task 8's — `minimap.enabled: false`,
`lineNumbers: 'on'`, `renderWhitespace: 'none'`, `padding` 8 px, `theme: 'vs-dark'`.

**Three of Steward's settings are workarounds for a library it no longer uses, and must be left on
here:** folding, the folding ribbon, and bracket-pair colouring. Steward turned all three off to stop
CodeEditSourceEditor 0.15.2 crashing. Turning them off in StewardX would import a bug we do not have.
`verify:monaco` already asserts folding works; the acceptance criterion for the whole phase says so
too.

Per-tab caret and scroll: `saveViewState` on leaving a tab, `restoreViewState` on returning. One
editor instance is re-pointed at each document's model — do not create an editor per file.

Dirty tracking hangs off the model's own change event. The Swift survey warns that Steward had to
avoid the delegate callback because a formatter could swallow it and a bare newline would then not
mark the file dirty; Monaco's `onDidChangeContent` has no such gap, but the failure mode is worth a
test: type a newline, assert dirty.

Add the ⌘S menu item in `src/main/menu.ts` in this task, following Phase 2's pattern: the menu
sends a channel and the renderer listens. A task that cannot press its own shortcut cannot test it.

Save (⌘S) — refuse when the document is clean, so a clean file cannot raise a spurious conflict.
Otherwise send the text and the baseline to the main process, which applies the conflict rule from
Task 4. On a conflict, ask: Overwrite, Keep Disk Version, Cancel. On a write failure, keep the tab
open and the buffer dirty, and say why. Advance the baseline to **the text that was written**, not to
the buffer as it stands after the write, so edits typed during the save stay dirty.

External reload — on a change signal naming the file or any ancestor directory, re-read. Skip a dirty
document entirely: do not even read. Skip when the re-read equals the baseline, which collapses the
common case (a sibling file changed, so every open tab in that directory got named) to nothing. Apply
a reload to a live editor **atomically** — one `setValue` or one `applyEdits`, never a partial
mutation. That is the one thing worth carrying from Steward's fold-calculator crash: a renderer must
never see a half-rewritten document.

**Acceptance:** tests for dirty on a bare newline; clean save is a no-op; the conflict truth table
end to end; the baseline advancing to the written text; a dirty document not reloading; an unchanged
re-read producing no change event. `npm test` clean.

---

### Task 7: The tab bar and viewer routing

**Files:** `stewardx/src/renderer/fileViewer.ts`, `stewardx/src/renderer/tabBar.ts`,
`stewardx/src/renderer/viewer.css`, tests.
**Authority:** `survey-viewer.md` §1 (routing), §7 (errors and empty states).

The tab strip renders `fileTabs` from Task 3: preview tabs in italic, a dot for dirty, a close button
per tab, and the disambiguated titles. ⌘W closes the active tab, and falls through to closing the
window when there is nothing closable — that fall-through is not optional, and neutral focus after a
close must still admit ⌘W or the second press closes the window.

Routing, in Steward's order, with QuickLook replaced:

| result from `read` | shown |
|---|---|
| still loading | nothing for **400 ms**, then a small spinner |
| `text` | the Monaco editor |
| `tooLarge` | a notice with the size and the limit, and a Reveal in Finder button. The file is never decoded, and no preview is offered as a fallback |
| `nonText`, image extension | an `<img>` |
| `nonText`, `.pdf` | an `<embed>`. Chromium has a PDF viewer; if it fails here, say so in the report and do **not** reach for pdf.js — that is a sixth dependency and needs the design doc changed first |

**Neither of those takes a `file://` URL.** Get the bytes over the bridge and render them from a blob
URL this view creates and revokes. Task 1's report states the renderer's origin; if it moved off
`file://`, a workspace file is cross-origin and the CSP blocks it **silently**, leaving a blank pane
and an empty console. Going through the bridge is correct on either origin, so do it either way.
| `nonText`, anything else | "Open externally", with the button |

Selection states above the file: nothing selected, and a directory selected, each get their own
message, matching Steward's wording in intent.

The routing re-stats **live**. Steward's `changeToken` exists for exactly one reason: a file deleted
while selected must fall to the empty state, and a cached stat would show a stale preview. Do not
cache `Stats` per tab.

**Hide the editor on a non-text branch; never dispose it.** Task 6 owns one Monaco instance for this
column and saves per-tab caret and scroll into it. Recreating it after an image preview throws that
away, and the caret jumps to the top of the file.

Add the ⌘W menu item in `src/main/menu.ts` in this task, for the reason Task 6 adds ⌘S.

**Four things Task 6 hands you, and every one is easy to drop silently:**

- **Listen for `menu:save`.** Task 6 added the ⌘S menu item, and nothing in the renderer listens for
  the channel — the key is dead until you wire it. Nothing fails; the shortcut simply does nothing.
- **Build the conflict alert.** Overwrite, Keep Disk Version, Cancel. Task 6 shipped and tested both
  arms it needs — `save({ force })` and `discardChanges` — but nothing asks the question yet.

- **Pass the persisted word-wrap setting into the editor.** Task 6 added `uiState.wordWrap()` to the
  bridge because it is the task that reads it. Mounting the editor with a literal `false` instead
  would kill both that setting and Task 8's toggle, and nothing would fail — the editor would simply
  never wrap. Read it and pass it, and test that the value reaches the editor.
- **Minify the renderer bundle.** This is the commit where Monaco first enters `out/renderer/main.js`,
  so it is the commit that ships the weight — 5.29 MB unminified when Task 1 measured the check
  harness. Add `minify: true` to the renderer build in `esbuild.mjs` and record the before and after
  sizes in your report.

**Acceptance:** happy-dom tests for the routing table, the 400 ms spinner delay, the preview-tab
italic and the dirty dot, the ⌘W fall-through, and the deleted-file case falling to empty. `npm test`
clean.

---

### Task 8: Four columns, and what is remembered

**Files:** `stewardx/src/renderer/main.ts`, `stewardx/src/renderer/workspacePanes.ts`,
`stewardx/src/renderer/splitter.ts`, `stewardx/src/main/configStore.ts`,
`stewardx/src/main/ipc.ts`, `stewardx/src/preload/preload.ts`, `stewardx/src/main/menu.ts`, tests.
**Authority:** `survey-documents.md` §6 (persistence shape); `Steward/Views/WorkspaceView.swift:472-491`.

Nest two `SplitterView`s to make three columns to the right of the sidebar: tree, viewer, terminals,
with the minimum widths and weights in this plan's Architecture table. Do not generalise `SplitterView`
to N panes.

**Import `fileTree.css` and `viewer.css` in `main.ts`.** Neither ships otherwise: Tasks 5 and 7 wrote
them, and nothing imports them yet. Their CSS tests read the files off disk, so those tests pass
whether or not the stylesheets are ever bundled — the tree and the viewer would simply render
unstyled. Nothing else mounts the viewer either; construct it here.

**The alert layer is column-modal, not window-modal.** Task 7 built the conflict alert inside the
viewer column, so it does not block the rest of the window. Decide whether that is enough or whether
it should cover the window, and say which you chose.

Two things are remembered, and they are remembered differently, because Steward remembers them
differently and for good reasons:

- **Column widths, per workspace.** A file `~/.config/stewardx/layout.json`, keyed by workspace id,
  holding ratios rather than pixels so they survive a window resize.
- **Open tabs, per workspace.** A file `~/.config/stewardx/open-files.json`, keyed by workspace id:
  the file tabs in order with their preview flag, and the active path. Absolute paths, not
  symlink-resolved. On restore, drop entries whose file no longer exists, and if none survive, change
  nothing. A missing or corrupt file is a silent no-op — it must never stop the app starting, which is
  the rule `readCollapsedGroups` already follows.

Steward stored these in `UserDefaults` and the survey marks its flush timing `UNVERIFIED`. We are not
porting that uncertainty: write a debounced JSON file and say so.

The left column hides and shows, app-wide and persisted, from a View menu item. Hidden, it renders
nothing at all — no tree, no watcher behind a pane nobody can see.

This task's menu work is the two View-menu toggles only: hide the left column, and word wrap. ⌘S
arrived with Task 6 and ⌘W with Task 7, each with the behaviour it drives.

**Acceptance:** column ratios and open tabs both survive a workspace switch and an app restart; a
corrupt `open-files.json` starts the app with no tabs and no error dialog; `npm test` clean.

---

### Task 9: Prove it through the real app

**Files:** `stewardx/e2e/files.spec.ts`, and whatever `e2e/launchApp.ts` needs.

This task **may** run `npm run test:e2e`. No earlier task may. It runs with `STEWARDX_HIDE_WINDOW=1`,
the off-screen fixture Phase 2 added.

The phase's headline claim is that issue #69 is gone, and the parent plan says it is proven, not
asserted:

1. Open a fixture file with a 500-character line, word wrap **off**. Scroll right. Assert the last
   character of that line is visible. Steward cannot do this — an unfixed upstream bug in
   CodeEditTextView 0.12.1 keeps the text view from growing past the viewport.
2. Fold a block and assert the folded lines are hidden. Steward's editor had to disable folding
   outright.
2b. **Put the caret beside a brace and assert the matching-bracket decoration renders.** Steward
   disabled bracket-pair emphasis to stop a crash, so this is the third of its three editor
   workarounds and the only one still unproven at the pixel. `verify:monaco` cannot close this gap:
   Monaco bails out of recomputing brackets unless the editor has widget focus, and the hidden window
   that check runs in never gets it. This suite has a real window, so it is the only place the
   decoration itself can be observed.
3. Click a file in the tree, assert it opens as a preview tab; double click another, assert it pins;
   assert the preview slot was reused in place.
4. Edit a file, assert the dirty dot, ⌘S, assert the dot clears and the bytes on disk match.
5. Change a file on disk under a clean open tab and assert the editor picks it up.

**Acceptance:** the suite passes, and the previous Phase 2 e2e specs still pass with it.

---

## Definition of done for the phase

- `npm test`, `npm run typecheck`, `npm run build`, `npm run verify:pty`, `npm run verify:monaco` all
  clean, and `npm run test:e2e` green including the Phase 2 specs.
- Shipped dependencies are exactly five. The budget is now closed.
- `git diff <phase base>..HEAD --stat -- Steward/ StewardTests/ StewardUITests/ Packages/ project.yml
  Steward.xcodeproj build-and-run.sh` is **empty**. The Swift app is untouched.
- Open a real workspace: the tree lists it, a click previews a file, a double click pins it, a long
  line scrolls sideways, a fold folds, ⌘S saves, and the terminals from Phase 2 are still live in the
  third column.
- The parent plan's Phase 3 section is marked COMPLETE and records the four rulings this plan makes
  about scope, so the deferred work is scheduled rather than lost.
