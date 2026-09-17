# StewardX Phase 9 — Lifecycle

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development to implement this plan
> task by task.

**Goal:** StewardX brings back the workspaces that were running when it quit, stops idle ones when asked to, and
never loses an unsaved buffer to a quit, a window close or a workspace removal.

**Architecture:** all lifecycle logic lives in main, beside `SessionManager`, as pure modules with injected clocks,
spawners and dialogs. Main asks the renderer only for the one thing that exists only there: the unsaved buffers.

**Tech stack:** Electron, TypeScript, Vitest (node and happy-dom), Playwright. No new dependency.

**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`
**Parent plan:** `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md`, §"Phase 9".
**Surveys:** `.superpowers/sdd/2026-09-17-stewardx-phase-9-lifecycle/survey-swift.md` and `survey-seams.md`, cited as
`swift §1` and `seams §3`. **Every exact value — constants, dialog text, test lists — lives in a survey, not here.**
This plan argues and rules; the surveys specify.

---

## What is already built

Phases 0 to 8 are on `main`. Phase 7's live acceptance run still waits for `gh`/`fizzy` log-in; nothing here
depends on it. Parts of this phase exist already: `AsyncSemaphore` is ported as `src/main/semaphore.ts`
(`swift §7`), the clean remove confirmation exists (`swift §9`), and the config keeps a top-level `idleEviction`
key on write but nothing reads it (`seams §2`).

Phase 9 replaces 1,001 lines of Swift across eight files. Two things the surveys found shape it:

- **A live bug.** "Remove from StewardX…" stops no session, although its dialog says it does (`seams §4`).
- **A test that forbids the quit guard.** `test/main/quit.test.ts` fails if `main.ts` names `before-quit` or
  `will-quit`, because killing a pty during `will-quit` aborted the app five times out of five (`seams §3`).

---

## Global Constraints

1. **No new shipped dependency.** The budget stays at seven.
2. **No UI framework.** Hand-written DOM; a component returns a `View` (`{ el, dispose }`).
3. **Both apps stay buildable and launchable** on every commit. The Swift tree is not touched.
4. **`~/.config/steward/` is read-only.** StewardX writes only under `configDir()` (`~/.config/stewardx/`, or
   `STEWARDX_CONFIG_DIR`). The e2e does not sandbox `HOME`, so a write anywhere else escapes the fixture (`seams §6`).
5. **No `node:*` import reaches the renderer.**
6. **A pty's exit reaches JavaScript before Node tears down, never during it** (P9-R5).
7. **Run the full e2e suite after every task, and again before the phase closes.** The controller's sandbox cannot
   launch Electron, so the user runs it; a task is not complete until that run is green.
8. **Test safety (binding, from the Phase 7 incident).** No destructive command text anywhere
   (`test/noDestructivePayloads.test.ts` enforces it). No mutation may reach a real process, a shell command line,
   a path or quoting. No private data in any output. Unit tests that write config set `STEWARDX_CONFIG_DIR` to a
   `mkdtemp` directory.

---

## Rulings

- **P9-R1 — The active set is a file.** `active-workspaces.json` under `configDir()`, shape `{ "ids": string[] }`,
  written atomically (temp file, then rename) through its own `SerialQueue`. A missing or corrupt file reads as an
  empty set and is never rewritten by the read. It is not seeded from Steward's `UserDefaults`: that store is outside
  `~/.config/steward/`, and the first StewardX launch restoring nothing costs one click per workspace.
- **P9-R2 — "Running" is `SessionManager.state().running`** (`seams §1`): a pane with `pty !== null`. A failed spawn
  leaves `pty` null, so it never enters the set, as in Steward (`swift §1`).
- **P9-R3 — The restore runs in main, once per process,** after the first window loads. It spawns through
  `sessions.open` without selecting anything (`seams §1`), paces spawns and not iterations by 1 s, looks each
  workspace up again at its turn and skips missing or archived ones (`swift §1`, every rule in its table).
  `main.ts` keeps the `SessionManager` that `registerHandlers` returns instead of discarding it.
- **P9-R4 — Two save rules, as the README states.** The set is saved on every running-set change, except while the
  restore walks its list or after `suspendSaving()` was called. The restore's end writes through `record`, which
  writes nothing when the run opened no session (`swift §1`).
- **P9-R5 — Quit drains the ptys before Node tears down.** `quit.test.ts` rests on a measurement from Phase 2:
  killing a pty in `will-quit` aborted 5/5, not killing aborted 0/5. The field disagrees. The machine holds 20
  Electron crash reports from 14 to 17 September with one stack: node-pty's thread-safe exit callback throws inside
  `node::FreeEnvironment` → `CleanupHandles`, with no quit handler registered. A pty that exits while Node tears down
  aborts the app whether or not StewardX killed it, and Phase 9's relaunch e2e quits with twelve live ptys. So the
  rule turns around: on an approved quit, main kills every pty and waits until each exit has reached JavaScript,
  bounded at 3 s, and only then lets the quit continue. `quit.test.ts` changes to assert that order. Before the
  code, Task 4 measures it: a standalone Electron script that spawns twelve ptys and quits, run ten times without
  and ten times with the drain, by the user outside the sandbox; the abort counts go in the report. Cost if wrong:
  the drain adds up to 3 s to a quit, and the measurement shows it before it ships.
- **P9-R6 — The quit guard checks unsaved buffers only,** across every workspace's store, as Steward's does
  (`swift §4`). It does not ask about running sessions or dirty git: the acceptance quits with six running, and
  Steward never asked. The window's `close` goes through the same guard, because on macOS closing the window
  drops the renderer and its buffers while the app keeps running (`seams §3`).
- **P9-R7 — Main asks, the renderer answers.** Two invoke channels from main to the renderer:
  `lifecycle:dirtyDocuments(ids | null)` returns `{ path, name, workspaceID }[]` across all of `FileViewer`'s
  stores, and `lifecycle:saveDocuments(paths)` saves each through the viewer's existing save path and its conflict
  alert (`src/renderer/viewerAlerts.ts`), returning `{ cancelled: boolean, failed: { name, reason }[] }`. Main shows
  the prompt and the failure report with `showMessageBoxIn`, using the Swift text verbatim with "Steward"
  replaced by "StewardX" (`swift §4`, `§6`). If the renderer does not answer within 5 s, main asks
  "StewardX couldn’t check for unsaved changes. Quit anyway?" with `Quit` and `Cancel` (default `Cancel`).
- **P9-R8 — Restart is `app.relaunch()` then `app.quit()`,** through the guard; a cancelled quit clears the pending
  relaunch (`swift §5`). The app menu gets "Restart StewardX". The shell loop and its quoting tests are not ported.
- **P9-R9 — `Diag` is not ported.** Its stall monitor watched the AppKit main thread, where SwiftTerm drew; xterm
  draws in the renderer (`swift §8`, `§10.9`). Cost if wrong: a later phase adds one when a stall is measured.
- **P9-R10 — Idle eviction stops, it does not evict.** `SessionManager.stop(id)` kills both panes and keeps the
  record and its scrollback. `open()` on a record whose panes are all stopped respawns both, keeping the buffers.
  The config is the top-level `idleEviction` block of StewardX's `workspaces.json`, decoded by Steward's rules
  (`swift §3`); it is re-read when the config changes. The sweep, clocks, coalescing and foreground exemption port
  exactly (`swift §3` table). "Set to Idle" ships in the workspace row menu, as it is the same `stop`.
- **P9-R11 — The renderer can read the terminal state.** A `terminals:state` invoke returns the current
  `TerminalState`, and the sidebar reads it once after it subscribes, so a restore that publishes before the window
  loads is not lost (`seams §1`).
- **P9-R12 — Removal keeps its promise.** Removing a workspace stops and evicts the sessions of the workspace and
  every cascaded worktree, and removes their Claude spaces. Before it, the removal checks their unsaved buffers:
  none → the existing clean prompt; some → the Save All / Cancel / Don’t Save prompt with the delete wording
  (`swift §6`). The permanent worktree delete gains the "Delete Anyway" variant, with no Save; the forced purge
  never prompts (`swift §2`, `§6`). The active set follows by P9-R4, with no extra code.

---

## Tasks

Each task names its surveys. The implementer reads those sections before writing code. Every task ends with
`npx tsc --noEmit`, `npm run build`, `npm test` (known sandbox failures only), a mutation proving each new test
RED, and a commit.

### Task 1 — The active set and the restore loop, as pure code

**Files:** create `src/main/activeWorkspaces.ts`, `test/main/activeWorkspaces.test.ts`.
**Survey:** `swift §1` (all rules and all twelve tests), `seams §2` (`SerialQueue`, atomic write in `configStore.ts`).

**Produces:**
- `readActiveSet(dir: string): Promise<string[]>` and `saveActiveSet(dir: string, ids: Iterable<string>): Promise<void>` (P9-R1).
- `restorableIDs(saved: readonly string[], workspaces: readonly Workspace[]): string[]` — config order, unknown ids dropped.
- `class ActiveSetRecorder { constructor(save: (ids: string[]) => Promise<void>); onRunningChanged(running: ReadonlySet<string>): void; beginRestore(): boolean; endRestore(running: ReadonlySet<string>, opened: ReadonlySet<string>): void; suspendSaving(): void; readonly isRestoring: boolean }` — P9-R4; `beginRestore` succeeds once per instance.
- `restore(ids: readonly string[], deps: { lookup(id: string): Promise<Workspace | undefined>; spawn(workspace: Workspace): void; sleep(ms: number): Promise<void>; staggerMs: number; cancelled(): boolean }): Promise<void>` — P9-R3.

Port every Swift test in `swift §1` as a Vitest case with the same name in words, plus: a corrupt file reads empty
and stays on disk unchanged; a save writes through a temp file and a rename; `suspendSaving` stops later saves.
Use a fake `sleep` that records calls; the stagger test asserts the calls, not wall time.

### Task 2 — Restore at launch, and the relaunch acceptance

**Files:** modify `src/main/main.ts`, `src/main/ipc.ts`, `src/main/sessions.ts` (a running-change listener),
`src/preload/preload.ts`, `src/renderer/sidebar.ts`; create `e2e/restore.spec.ts`; modify `e2e/launchApp.ts`.
**Survey:** `seams §1` (the `main.ts:68` gap, `broadcast`, sidebar subscription), `seams §6` (`launchApp`, `quitApp`).
**Consumes:** Task 1.

- Keep the `SessionManager`; build one `ActiveSetRecorder` over `saveActiveSet(configDir(), …)`; feed it from the
  running-set change (the `publishIfChanged` point).
- After the window's `did-finish-load`, run `restore` once with the live workspace list read at each turn and
  `staggerMs: 1000`, then `endRestore`.
- P9-R11: the `terminals:state` invoke, and the sidebar's read after subscribing, with a component test.
- `launchApp` gains `relaunch()` on the returned handle: quit, then launch again on the same root and config dirs.
- **Acceptance e2e:** open six fixture workspaces, wait until the sidebar shows six running, relaunch, and assert
  six running within 20 s with none selected. A second case: a relaunch with a `workspaces.json` that fails to
  parse restores nothing and leaves `active-workspaces.json` byte-identical. A third: a workspace removed from the
  config between runs is skipped.

### Task 3 — Idle eviction and Set to Idle

**Files:** create `src/shared/idleEviction.ts`, `src/main/idleSweep.ts` and their tests; modify
`src/main/sessions.ts`, `src/main/configStore.ts` (read the `idleEviction` block), `src/main/ipc.ts`,
`src/renderer/sidebarMenus.ts`, `src/preload/preload.ts`; create `e2e/idle.spec.ts`.
**Survey:** `swift §3` (config rules, the sweep table, all tests), `seams §1` (`evictWorkspace`, foreground), `seams §2`.

**Produces:** `decodeIdleEviction(raw: unknown): IdleEvictionConfig` with `DISABLED`; `SessionManager.stop(id)`
and the respawning `open` (P9-R10); `IdleSweep` with injected `now` and `setInterval`, fed by pane output and
`setForeground`.

Port every Swift test in `swift §3`; the two that ran a real shell use `FakePty`. The e2e writes
`idleEviction: { enabled: true, foregroundIdleMinutes: 0, outputQuietMinutes: 0 }`, opens two workspaces, selects the
second, and asserts the first leaves the running set within 45 s while its scrollback survives a reselect. "Set to
Idle" stops the selected workspace.

### Task 4 — The quit guard, the window close, and Restart

**Files:** create `src/main/quitGuard.ts`, `src/main/unsavedPrompt.ts`, their tests, `e2e/quit.spec.ts`; modify
`test/main/quit.test.ts`, `src/main/main.ts`, `src/main/menu.ts`, `src/preload/preload.ts`,
`src/renderer/fileViewer.ts`, `src/renderer/main.ts`.
**Survey:** `swift §4` (decision core, all three alerts verbatim, all tests), `swift §5`, `seams §3`.
**Consumes:** Task 1's `suspendSaving`.

- P9-R5: the measurement script first (`scripts/quit-abort-probe/`, not shipped), then `quit.test.ts`, then the drain.
- P9-R7: `FileViewer.dirtyDocuments(ids | null)` across its stores, and `saveDocuments(paths)` through the
  existing save and conflict path; the two channels in preload.
- `unsavedPrompt.ts`: `confirmDiscarding` and the text builders for "quitting" and "deleting", ported with every
  test in `swift §4`, over an injected `ask` so no dialog opens in a unit test.
- `quitGuard.ts`: `before-quit` and the window `close` call `preventDefault` until the guard approves, then quit or
  close again. On an approved quit it calls `suspendSaving()` first, then drains the ptys (P9-R5), so the drain's
  exits never shrink the saved set. The 5 s no-answer path of P9-R7.
- P9-R8: "Restart StewardX".
- `launchApp`'s `quitApp` and `close` stub the dialog to answer "Don’t Save" before they quit, so a spec that
  leaves an edited buffer does not hang on the new prompt; `quit.spec.ts` opts out.
- **e2e:** stub `dialog.showMessageBox` in main through `app.evaluate`; edit a file; Quit → Cancel keeps the app and
  the buffer; Quit → Don’t Save quits; with nothing dirty, Quit asks nothing. Then rerun `restore.spec.ts` in the
  same run.

### Task 5 — The deletion guard

**Files:** modify `src/main/ipc.ts`, `src/shared/workspaceMutate.ts`, `src/main/confirmRemoveWorkspace.ts`,
`src/main/worktrees.ts`, `src/shared/worktreeFlows.ts`, `src/renderer/sidebarMenus.ts` (the stale comment), and
their tests; create `e2e/removeWorkspace.spec.ts`.
**Survey:** `swift §2`, `swift §6` (both flows, all alerts, all tests), `seams §4`.
**Consumes:** Task 4's `unsavedPrompt.ts` and the dirty channels.

- P9-R12. The remove mutation returns the cascaded ids; the handler checks their buffers, confirms, then stops and
  evicts each session and removes each Claude space. Confirmation happens before any eviction.
- **e2e:** remove a running workspace with a worktree; assert both leave the running set and no pty survives
  (`terminals:state`), and a relaunch does not restore them.

### Task 6 — Close-out

The mutation sweep under constraint 8 over the pure modules of Tasks 1, 3, 4 and 5, with the pre-sweep grep. A
parity table: every Swift test named in the surveys mapped to a Vitest case or a stated reason. The README's
"Restoring active workspaces" section gains a short StewardX paragraph (the file, main-side restore, idle stop
keeps scrollback). The master plan marks Phase 9 complete. The comment-staleness pass.

---

## Acceptance

The parent plan's criterion: quit with six workspaces running; relaunch brings back six. Task 2 proves it end to
end, and Task 4 reruns it with the quit guard in place.

## What this phase does not do

- No `Diag` port (P9-R9) and no restart shell loop (P9-R8).
- No seeding from Steward's `UserDefaults` (P9-R1).
- No prompt about running sessions or dirty git on quit (P9-R6).
- Nothing is pushed.
