# StewardX Phase 5: Workspace management — StewardX starts writing

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to
> implement this plan task by task.

**Parent plan:** `docs/superpowers/plans/2026-09-08-stewardx-rewrite.md` § Phase 5
**Spec:** `docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md`
**Surveys:** `.superpowers/sdd/2026-09-13-stewardx-phase-5-workspace-management/survey-*.md`
(store, settings, commands, activity-services, stewardx-config). Each task names the survey
section its implementer must read. The surveys carry the exact values; this plan carries the
architecture and the rulings.

**Goal:** you no longer need Steward to manage workspaces.

**Acceptance:** add a workspace in StewardX; Steward's config is untouched. Both apps still open.

---

## This phase is the one-way door

Phases 1 to 4 read `~/.config/steward/workspaces.json` and never wrote it. Two readers cannot
corrupt a file. This phase makes StewardX a writer of its own copy, and from here the two
configs drift apart.

The user opened the door on 2026-09-13, after using Phases 1 to 4. The parent plan's gate is
met.

---

## Global Constraints

Every constraint of the parent plan applies. The four that bind this phase hardest:

- **Shipped dependencies: five, and it stays five.** This phase adds none. The JSON5-tolerant
  reader it needs already exists (`src/shared/decodeConfig.ts`, Phase 1).
- **Never write to `~/.config/steward/`.** Read it once, on the first launch of this version,
  and never again except when the user asks.
- **No UI framework.** Hand-written DOM through `h()`.
- **`npm test` stays safe to run unattended.** `npm run test:e2e` only when asked.

---

## The constraint that decides the phase

The spec promises:

> The schema does not change. `workspaces.json` written by either app stays readable by the
> other, so a fallback to Steward is always possible.

That promise is not free. StewardX models a **strict subset** of Steward's schema, and will
keep doing so until Phase 10 — `fizzyBoardID`, `workStatus`, `commands`, `issueSource` and the
top-level `idleEviction` block are all real, live config that no StewardX code reads today.

Steward's own writer drops keys it does not model (Swift's synthesized `Codable`, no
unknown-key passthrough — survey-store §4). Steward can afford that: it models everything.
StewardX cannot. A StewardX writer that serializes a typed object deletes every unmodelled
field on the first save, silently, and the fallback the spec promises dies with it.

### Ruling P5-R1 — the writer round-trips unknown keys

**StewardX keeps the parsed JSON object for every workspace and for the file's top level, and
merges typed changes onto it on write.** It never serializes a typed object as the whole
document.

- *Why:* the spec's fallback promise, and `idleEviction` — a top-level, hand-edited, UI-less
  settings block that nothing in StewardX reads (survey-settings). A `{workspaces: [...]}`
  serializer deletes it on the first save and the only symptom is that idle eviction quietly
  stops working.
- *This deliberately diverges from Steward*, which drops unknown keys. It diverges in the safe
  direction: StewardX preserves more than Steward does. Survey-store §7.2 asks for a deliberate
  decision; this is it.
- *Cost if wrong:* the file accumulates keys nothing reads. Harmless, and visible in a diff.

### Ruling P5-R2 — `archivedAt` keeps Apple's reference-date encoding

Steward encodes `Date` with `JSONEncoder`'s default `.deferredToDate`: **a number of seconds
since 2001-01-01**, not ISO-8601 and not Unix epoch (survey-store §1).

StewardX writes the same number. `UNIX_EPOCH_TO_REFERENCE_DATE = 978_307_200` seconds.

- *Why:* an ISO string in that field makes the file unreadable by Steward — the fallback dies,
  and the failure appears as a parse error on a file StewardX says it wrote correctly.
- *Cost if wrong:* one field, caught by the first round-trip test.

### Ruling P5-R3 — a bad file freezes every mutation, and says so

Steward gates every mutator on `canMutate == (loadError == nil)`, and `save()` itself
re-checks. A duplicate id or malformed JSON makes the **whole store** read-only, and the file
is never overwritten (survey-store §2, §4).

StewardX copies the gate and **adds what Steward lacks: a visible reason.** Steward surfaces
`loadError` in its UI; StewardX must too. An Add Workspace button that silently does nothing is
worse than an error message.

- *Cost if wrong:* a user hand-edits a typo, and every write is refused with no explanation.

### Ruling P5-R4 — the sidebar gets a config-changed push

`SidebarView.load()` reads the workspace list exactly once. There is no watcher and no push
channel (survey-stewardx-config §7). Every mutation this phase adds would be invisible until
relaunch.

Main broadcasts `config:changed` after every successful write; the renderer reloads and
re-renders. The row reconcile (`rowKey`) already handles insert and remove correctly — only the
trigger is missing.

**No file watcher on `workspaces.json`.** Steward has none (survey-store §6) and a watcher on a
file the app itself writes re-triggers on its own writes. A hand-edit while StewardX runs needs
a relaunch, exactly as in Steward. `File ▸ Re-import from Steward` is the one manual reload.

### Ruling P5-R17 — `add` and `addWorktree` refuse a duplicate id

Fact 4 says duplicate ids are rejected at **load**, not at add, and freeze the whole store. That
is Steward's real behaviour and the port copies it at the reading end. At the writing end it is
a trap: `add` appends whatever it is given, so a double-submit writes a file that the next read
refuses — and because P5-R10 makes every mutation re-parse first, every mutation is then refused
too. The user is left with a config only a text editor can repair.

Both `add` and `addWorktree` now return `null` — the refusal convention — when the id is already
present. Same trade as P5-R14: faithfulness there costs a file the next load rejects, and the
divergence costs nothing a caller can want.

- *Reachable how:* Task 5c's Create button, double-clicked, before the first write lands. P5-R18
  closes the race; this closes the corruption it would have written.
- *Cost if wrong:* a caller that genuinely wanted two rows with one id cannot have it. There is no
  such caller, and the config format cannot express it.

### Ruling P5-R19 — the mutating menu items are hidden by a failed read, not disabled

Steward builds its row menu with `if let` on handlers that are nil when `store.canMutate` is
false, so Group, Workspace Settings and Remove are **absent** from the menu on an unparseable
config — not greyed out (survey-sidebar-ui §1a). A port that renders every item and toggles
`disabled` shows three items Steward never shows.

StewardX cannot ask a stored `canMutate`: P5-R10 made it the result of the parse inside the write
itself. What the sidebar does have is the outcome of its own last read — the same value that
raises the banner. A failed read means the file is unparseable, so every mutating item is omitted.

The gate is advisory, not the guard. The real refusal stays where P5-R3 put it: `writeWorkspaces`
re-parses and refuses. A menu built from a stale successful read can still offer an item whose
write is then refused, and that is the correct order of defences.

- *Cost if wrong:* on a config that broke since the last read, the user picks an item and gets the
  banner instead of a change. No write happens either way.

### Ruling P5-R20 — the archived list unarchives and removes; it does not delete from disk

Steward's archive modal has a `Delete…` that runs `git worktree remove`, and a 1-week purge that
force-removes on a timer (survey-sidebar-ui §3c, §4). Neither ships here.

StewardX cannot create a git worktree yet, so it has no worktree of its own to remove from disk;
what it would be deleting is a directory some other tool made. And the purge deletes user work on
a clock, in an app whose config is one week old. The honest subset is the two operations that only
touch `workspaces.json`: **Unarchive**, and **Remove from StewardX** — the same `remove` mutation
the sidebar's own row uses, which takes nothing off disk.

- *What the user loses:* nothing they cannot do in Steward, which still runs beside this app and
  still owns the destructive path.
- *Cost if wrong:* an archived list that can grow without bound. It is a list of rows in a JSON
  file, and Steward's purge still reaches them.

### Ruling P5-R18 — the read-mutate-write is one queued step, owned by `configStore`

Task 4 put the sequence in the IPC handler: read, apply, write. Two mutations arriving together
both read the same list, and the second write discards the first. Nothing reports it — the losing
caller is told `written`.

The sequence moves into `configStore.mutateWorkspaces(apply)` and runs on a `SerialQueue`, the
class lifted out of `git.ts` where it already guards `.git/index.lock` for exactly this reason.
The handler keeps only payload validation and the clock.

- *Why the writer and not the handler:* the same argument as P5-R6 and P5-R16. Task 7 adds three
  more mutations, and a handler that forgets to take the queue is a silent lost update.
- *Cost if wrong:* mutations are serialised app-wide. They are user-speed and one small file, so
  the queue is never the bottleneck.

### Ruling P5-R16 — the change listeners fire at `atomicWriteWorkspacesFile`

Task 2b put the `onConfigChanged` notification at the end of `writeWorkspaces`. That covers the
mutation path and nothing else. `ensureStewardXConfig` writes the file too — that is what
`File ▸ Re-import from Steward` does — and it notifies nobody, so a re-import would land on disk
and leave every open window showing the list it replaced.

Both go through `atomicWriteWorkspacesFile`. Moving the notification there, on the success path
after the rename, covers every writer there is and every writer Task 7 adds.

This is the same argument P5-R6 makes one level up: the broadcast belongs to the writer, because
a call site that forgets is a silent staleness bug and nothing reports it. P5-R6 put the
subscription at `configStore`; P5-R16 puts the emission at the file write.

- *Side effect, deliberate:* the first-launch copy from `app.whenReady()` now emits before any
  window exists. `broadcast` iterates `BrowserWindow.getAllWindows()`, so it is a no-op. No
  special case.
- *Cost if wrong:* none found. The notification is idempotent for the sidebar, whose handler is
  a reload.

### Ruling P5-R15 — Task 5 ships as three dispatches

Task 5 as written is six features — a sheet, a context menu, drag and drop, an archived list, a
menu command with a confirmation, and an error banner — across `sidebar.ts`, `sidebarRows.ts`,
`menu.ts`, `preload.ts` and at least one new module. One implementer, one diff, one review.

The review is the reason to split. Task 3 shipped correct code with four inert tests, and the
reviewer found them only because the diff was small enough to read line by line. A six-feature
diff hides that class of defect, and this is the task whose defects the user sees.

The cut is 5a (error surface and Re-import), 5b (context menu and archived list), 5c (New
Workspace sheet and drag onto a group), in that order: 5a is the smallest and establishes the
mutate-from-the-renderer path the other two reuse.

- *Cost if wrong:* two extra review seats. Against a UI task landing wrong in front of the user,
  that is cheap.

### Ruling P5-R14 — `moveRoots` deduplicates its ids, diverging from Steward

`moveRoots(list, ['a','a'], …)` emits `a` twice in Steward: `ids.filter(rootIDs.contains)` does not
deduplicate, so the id survives the root filter twice, is spliced twice, and is written twice —
producing exactly the duplicate-id file Steward's own comment says "the next `load()` rejects".

StewardX deduplicates. This is a deliberate divergence, in the same direction as P5-R1: where
faithfulness costs a bricked config and the divergence costs nothing, StewardX is safer than
Steward.

- *Nothing changes today* — no caller passes a duplicate. It removes a way for Task 5's drag
  handler to brick the config with one bad call.
- *Cost if wrong:* none that is reachable. A caller who genuinely wanted an id listed twice has no
  meaning to attach to it.

### Ruling P5-R13 — one `workspaces:mutate` channel, not one per mutation

Eight mutations would otherwise become eight IPC channels and eight handlers of identical shape,
each repeating read, mutate, write and the error contract. Instead: one channel taking a
discriminated union payload, and one handler that is the only place the read-mutate-write sequence
exists.

- *Why it matters beyond tidiness:* P5-R6 warns that "the one that forgets is a silent staleness
  bug". One handler makes forgetting impossible. It also gives the refusal contract — Task 3's
  `null` meaning "write nothing" — exactly one place to be honoured.
- *Cost if wrong:* a union to widen whenever a mutation is added, instead of a channel to add.
  Task 7 brings three more and will pay it either way.

### Ruling P5-R12 — Task 3 ships only the mutations whose fields StewardX models

The plan's Task 3 lists `setWorkStatus`, `setCommands` and `setWorkspaceSettings` alongside the
structural mutations. StewardX's `Workspace` (`src/shared/workspace.ts`) has none of the fields
those three set — no `workStatus`, no `commands`, no `issuesEnabled`, `pullRequestsFilter`,
`issueSource`, `fizzyBoardID`, `ghCommand`, `autoPullOnActivate` or `browserURL`. A mutation
cannot set a field the type does not have.

Adding those fields is Task 7's own described work ("per-workspace settings and app settings",
carrying facts 7, 8 and 9). So the three move to Task 7, which adds each field to `Workspace`,
to `configFile.ts`'s optional-field table, and to its mutation in one commit.

**Task 3 is therefore:** `add`, `addWorktree`, `remove`, `moveRoots`, `setGroup`, `archive`,
`unarchive`, and `rename`.

`rename` has no counterpart in Steward — `name` is only ever set by constructing a `Workspace`
(survey-store §2: "No dedicated rename method"). Task 5's row context menu needs one, so Task 3
adds it. It is the shortest possible mutation and copies nothing.

- *Cost if wrong:* Task 7 grows by three small functions it was already going to touch the types
  for. Nothing is rewritten.

### Ruling P5-R10 — no in-memory config cache

`configStore` stays stateless. Every read and every write re-reads and re-parses the file; there
is no cached `ConfigDocument`, no `loadError` field, and no load-once step.

Steward loads once at `init` and keeps the list in memory, so a file that goes bad later leaves
the good list standing. That model exists because Steward's store is a `@Published` object a
SwiftUI view is bound to. StewardX's reader is already stateless (survey-stewardx-config §1: no
cache, no watcher, a fresh parse per IPC call), and P5-R4 gives the renderer a push instead of a
binding.

- *What it buys:* `canMutate` is evaluated against the file **as it is at the instant of the
  mutation**, not against a snapshot taken at launch. That is strictly safer than Steward, which
  can serialize a stale good list over a file that went bad an hour ago.
- *`loadError` is therefore not a stored field* — it is the `{ ok: false, error }` a read or a
  write returns. P5-R3's visible reason is that string, surfaced by the renderer.
- *Cost if wrong:* one 35 KB parse per mutation, at user speed. And Steward's "keep the previous
  good list" nicety is not reproduced: a hand-edit that breaks the file mid-session makes the
  sidebar's next reload show the error rather than the last good list.

### Ruling P5-R11 — the first-launch copy is a startup step, not a side effect of a read

`ensureStewardXConfig()` runs once from `app.whenReady()`, before the window is created. A read
never copies. `File ▸ Re-import from Steward` calls the same function with the overwrite flag set.

- *Why:* a copy hidden inside `readWorkspaces()` fires on the dozens of unrelated `files:*` and
  `git:*` calls that resolve a workspace root, and each one has to decide whether it is the first.
  One call site, one decision, and the tests can drive it directly.

### Ruling P5-R5 — the `src/main/` leak is repaired in this phase, not after it

Ruling P4-R6 says renderer-facing types live in `src/shared/`. Seven types in four files break
it today (survey-stewardx-config §5): `ColumnRatios` and `ReadResult` (configStore); `PathKind`,
`ListResult`, `FileContents`, `WatchSignal`, `WriteResult` (fileSystem); `GitWriteOutcome`
(gitWrite); `MenuChannel` (menu).

This phase rewrites `configStore.ts` from the ground up and extends the menu, so two of the four
files are open on the table anyway. The sweep rides along in Task 2 rather than waiting for a
pass of its own — it has already survived two phases and grows every time.

---

## Architecture

### Where the config lives

| | path |
|---|---|
| Steward | `~/.config/steward/workspaces.json` |
| StewardX | `~/.config/stewardx/workspaces.json` |

On first launch of this version, if StewardX's copy does not exist and Steward's does, StewardX
**copies** the file byte for byte. Not a parse and re-serialize — a copy, so a config StewardX
cannot fully model is still transferred whole. From then on StewardX reads and writes only its
own copy.

`File ▸ Re-import from Steward` repeats the copy on demand, over an existing file, behind a
confirmation that names what it overwrites.

### The document model

```
ConfigDocument
  raw:        the parsed JSON object, kept whole          <- P5-R1
  workspaces: Workspace[]  (typed view, in file order)
  loadError:  string | null                               <- P5-R3
```

A write merges the typed workspace array back onto `raw`, field by field, and serializes with
sorted keys, two-space indent — matching Steward's `[.prettyPrinted, .sortedKeys,
.withoutEscapingSlashes]` so the two apps produce diffable files.

### The write itself

Node has no atomic write. Foundation's `Data.write(options: .atomic)` writes a temp file in the
same directory and renames it (survey-store §3). StewardX does that by hand:

1. `mkdir -p` the config directory.
2. Write to a temp file **in the same directory** (rename is only atomic within a filesystem).
3. `fs.rename` over the target.

A failure leaves the file untouched and sets `saveError`. It does **not** roll back the
in-memory state — Steward's documented behaviour is that memory runs ahead of disk and the
divergence is surfaced, not hidden (survey-store §7.8).

### Order is the file

There is no `order` field. Position in the array is the order, and worktrees are interleaved
directly after their parent's block, one level deep (survey-store §5). Every mutation preserves
that shape. A group is not an object — it is a string on each member, and the group's position
is the position of its first member.

---

## Facts the port must copy verbatim

Each is quoted with a line citation in the survey named beside it.

1. `archivedAt` is seconds since 2001-01-01. (survey-store §1)
2. Empty or whitespace-only file is treated as missing, not as a parse failure. (survey-store §4)
3. Malformed file: keep the previous in-memory list, set `loadError`, never write. (survey-store §4)
4. Duplicate ids are rejected at **load**, not at add, and freeze the whole store. (survey-store §4)
5. `remove` of unknown ids saves nothing at all. (survey-store §2)
6. A new worktree inserts after the parent's existing block, never at the end. (survey-store §5)
7. `setWorkspaceSettings`'s remote-command cascade is conditional and asymmetric: only on a real
   change, compares resolved (trimmed) values, skips plain worktrees on a set but reaches them on
   a clear. All three rules ship together or not at all. (survey-store §7.9)
8. `pullRequestsFilter` falls back to the legacy `pullRequestsEnabled` bool: filter wins if
   present; else `false -> "none"`, otherwise `"mine"`. (survey-store §1, survey-settings)
9. `ghCommand` is snapshotted into a worktree at creation, not inherited live. (survey-settings)
10. The palette matcher is **substring, not fuzzy**: score is the character offset of the
    case-insensitive hit in the primary field; a hit only in the secondary field scores
    `1_000_000 + offset`; no hit is filtered out. Ascending by score, tie-broken by a
    locale-aware natural compare (`file2` before `file10`). An empty query returns all commands
    unsorted and zero files. (survey-commands)
11. Workspace commands are **typed into the running login-shell pty** as `( cd '<root>' && cmd )`,
    not spawned as subprocesses. They inherit that shell's live environment. (survey-commands)
12. The activity log never touches disk. Caps: 200 entries per workspace, 4096 bytes of output per
    entry, 32 directory rings. Redaction strips URL userinfo **before** truncation. Cancelled runs
    are never logged. (survey-activity-services)
13. A drop resolves to `{ ids, before, group }` over the *rendered* rows: `group` from the first
    row above the insertion that names one, `before` from the first row at or after it whose
    anchor is not itself being dragged — a group header anchoring to its first member, which is
    how a collapsed group with no visible members still takes a drop.
    (`Steward/Views/SidebarItem.swift:80-127`)
14. `SidebarDropTests.testAnchorSkipsTheMovedRows` does **not** test what its name claims, and a
    faithful port inherits the hole. Its case (`[a,b,c]`, dragging `a` and `c` to position 1)
    starts the forward scan at `b`, which is not dragged, so the anchor is `b` with or without the
    skip. No case in that file lands the insertion on a dragged row, because the zero-distance
    rejection refuses every one that would. Task 5c added `[a,b,c]` dragging `a` and `c` to
    position 2, expecting `before: null`, which is the case that holds the guard.
    (`StewardTests/SidebarDropTests.swift:94`)
15. `⌃⌘[` / `⌃⌘]` are Previous / Next Workspace. They step the *rendered* row order, wrap at both
    ends, and enter from the near end when nothing is selected.
    (`Steward/Models/WorkspaceSidebarNavigation.swift:17-41`)

---

## Tasks

Tasks 1 to 6 reach the acceptance criterion. Tasks 7 to 12 are the rest of the phase's scope —
see "Splitting this phase" below.

### Task 1 — `src/shared/configFile.ts`: the document, its codec, and its round-trip

Pure, no Electron, no fs. Parse (reusing `decodeConfig.ts`'s JSON5-tolerant stripper), the typed
`Workspace` view, the `raw` carrier, the reference-date codec, duplicate-id detection, and
serialization with sorted keys.

Read: survey-store §1, §4, §5, §7.

The test that matters: **read a file carrying a top-level `idleEviction` block and a workspace
field StewardX does not model, change one workspace's name, serialize, and prove both survive
byte for byte.** A mutation of the merge that drops `raw` must turn this red.

### Task 2 — the P5-R5 sweep

Move all seven leaked types from `src/main/` to `src/shared/` and update every importer. The
inventory is 18 importing files across `src/` and `test/`, not the four the survey names as
sources — see the task brief.

**Split from Task 2b deliberately.** This is a wide mechanical rename with no behaviour change;
Task 2b is a behavioural rewrite of one file. Reviewing them in one diff means the rename buries
the rewrite. Two briefs, two reviews, and the sweep lands first so Task 2b writes its new code
against the final import paths.

### Task 2b — `src/main/configStore.ts`: the stewardx path, the copy, the atomic write

The first-launch copy, the atomic temp-plus-rename, `loadError` / `saveError`, and the
`canMutate` gate.

Read: survey-store §3, §4; survey-stewardx-config §1, §5.

### Task 3 — `src/shared/workspaceMutations.ts`: every mutation as a pure function

add, addWorktree (with the insertion index), remove (with cascade), moveRoots, setGroup,
archive, unarchive, rename. The three settings mutations moved to Task 7 — see P5-R12.

Read: survey-store §2, §5, §7. Steward's own tests for these are the port's test suite — find
them under `StewardTests/` and translate them in the same commit.

### Task 4 — the bridge and the push

The IPC channels for every mutation, and `config:changed` broadcast after every successful
write. The sidebar reloads and re-renders on it (P5-R4).

Read: survey-stewardx-config §3, §4, §7.

### Task 5 — the UI

New Workspace sheet, row context menu (rename, group, archive, delete), drag onto a group,
the archived list, and `File ▸ Re-import from Steward` with its confirmation. The `loadError`
banner required by P5-R3.

Split into three dispatches by P5-R15:

- **5a** — `File ▸ Re-import from Steward` with its confirmation, and the P5-R3 `loadError`
  banner. `SidebarView.setBanner` and the `{ ok: false, error }` path already exist from Phase 4
  and Task 4; what is missing is the menu item, the IPC channel onto
  `ensureStewardXConfig({ overwrite: true })`, the confirmation, and a banner that says what the
  user can do about it.
- **5b** — the row context menu (rename, Group, Archive, Delete) and the archived list.
  `openContextMenu` in `fileTreeMenu.ts` is the precedent and needs no new machinery.
- **5c** — the New Workspace sheet and drag onto a group. The sheet is the only piece with no
  StewardX precedent at all, and drag is the only caller of `moveRoots`, whose two Swift tests
  (`testDragIntoAGroupLandsWhereTheDropLineWas`, `testDragAboveACollapsedGroupLandsBeforeIt`)
  are parked in the ledger waiting for it.

### Task 6 — the acceptance criterion

A Playwright test that adds a workspace in StewardX and proves `~/.config/steward/workspaces.json`
is byte-identical afterwards. Run `npm run test:e2e` only when the user asks.

### Task 7 — per-workspace settings and app settings

Read: survey-settings, in full. Carry fact 7, 8 and 9 above.

Per P5-R12 this task also owns `setWorkStatus`, `setCommands` and `setWorkspaceSettings` — it is
the task that adds the fields they set to `Workspace` and to `configFile.ts`.

### Task 8 — the shortcut model and the palette matcher

Pure, and the highest-value unit tests in the phase. Read: survey-commands §1, §4. Copy the
matcher's existing test cases verbatim.

### Task 9 — the palette UI, the menu commands, Previous/Next Workspace

Read: survey-commands §2, §5, and fact 13.

### Task 10 — workspace commands

Typed into the pty, not spawned (fact 11). Read: survey-commands §3.

### Task 11 — the activity log, its pane, and refresh on activation

One recording chokepoint, not call sites (fact 12). Refresh on app foreground, not window focus.
Read: survey-activity-services §1, §2, §3.

### Task 12 — FileOperations, ExternalApps, and the rest of Clipboard

Read: survey-activity-services §4, §5, §6, §7. Note the traps: trash versus permanent delete,
and folder create is not recursive.

### Task 13 — close-out

Full suite, typecheck, build, `verify:monaco`, `verify:pty`, the Swift tree untouched, the
dependency count still five.

---

## Splitting this phase

Phase 5's stated goal is "you no longer need Steward to manage workspaces." Tasks 1 to 6 deliver
exactly that, and the acceptance criterion tests exactly that. Tasks 7 to 12 are a second phase's
worth of work — the palette, the activity log and all of `FileOperations` are missing from
StewardX entirely, not merely unported.

They stay in this plan because the parent plan lists them here. If the phase runs long, the
honest cut is after Task 6: the door is already open, the config is forked, and Tasks 7 to 12
become Phase 5b with no rework.

---

### Ruling P5-R21 — Add Workspace is a native folder picker, not a sheet

The plan calls Task 5c "the New Workspace sheet". The survey found there is no such sheet in
Steward to port: `WorkspaceListView.addWorkspace()` runs a bare `NSOpenPanel` in directory-only
mode, and `Workspace.forFolder(at:)` takes the folder's last path component as the name. There is
no name field, no path field, and no options anywhere in that flow.

So StewardX builds the same thing: `dialog.showOpenDialog` with `properties: ['openDirectory']`,
in the main process, behind `File ▸ Add Workspace…`. The OS dialog makes a non-existent path and a
plain file structurally unpickable, exactly as `NSOpenPanel` does — a typed-path field would need
validation Steward never had to write, to buy a field Steward never had.

- *Cost if wrong:* the name cannot be set at creation time. Task 5b's `Rename…` covers it in one
  gesture, which is also all Steward offers.

### Ruling P5-R22 — the duplicate-path rule ports, with its preference order collapsed

Steward never errors on a duplicate folder. It finds the existing row at that symlink-resolved
path, unarchives it, selects it, and creates nothing. That is the behaviour, not a validation
gap — the comment at `WorkspaceListView.swift:997-1000` argues it deliberately.

`workspace(atExpandedPath:)` prefers, in order: a visible top-level root, any visible row, any
top-level root, then the first match. StewardX's `Workspace` has no `hidden` field — the concept
does not exist in the config — so the four steps collapse to three: a non-archived root, any
non-archived row, then the first match in file order.

- *Cost if wrong:* picking a folder that two rows share selects the other one. Both rows are at
  the same path, which is the case Steward's own comment calls indistinguishable.

### Ruling P5-R23 — the drop resolution is a pure function; only the DOM layer is new

StewardX has no `List.onMove`. The drag itself is hand-built HTML5 drag-and-drop, which is new
code with no Swift counterpart. The *resolution* is not: `SidebarDrop.resolve` is a pure function
over the rendered rows, and `SidebarDropTests` has eleven test methods over it.

So the port keeps that seam exactly. `resolveDrop(items, draggedIndexes, insertionIndex)` lives in
`src/shared/`, takes the same three inputs SwiftUI's `onMove` supplies, and returns the same
`{ ids, before, group } | null`. The DOM layer's whole job is turning a pointer position into
`insertionIndex`. Every one of the eleven Swift tests then ports as a table row, including the
three parked in the ledger.

- *Cost if wrong:* nothing structural. The seam is where the tests already are.

### Ruling P5-R24 — drag is refused, not corrected, while the list is filtered or unreadable

Steward passes `nil` for the whole `.onMove` handler when `!store.canMutate` or `showActiveOnly`
is on: a drop anchored to a filtered list resolves against rows that are not all there, and the
comment says it "can't scramble the order" safely. StewardX carries both refusals, and the
active-only one matters more here than in Steward, because P5-R19 already hides the mutating menu
items on a failed read but says nothing about drag.

- *Cost if wrong:* the user must clear the filter before reordering. Against a reorder that writes
  a wrong order to the file the other app reads, that is nothing.

## Open questions this plan settles

| # | Question | Ruling |
|---|---|---|
| P5-R1 | Does the writer preserve fields StewardX does not model? | Yes. Round-trip the raw JSON. Diverges from Steward, in the safe direction. |
| P5-R2 | How is `archivedAt` encoded? | Seconds since 2001-01-01, copying Swift's `.deferredToDate`. |
| P5-R3 | What happens on an unparseable config? | Every mutation frozen, file never written, and — unlike Steward — a visible reason. |
| P5-R4 | How does the sidebar learn about a write? | A `config:changed` push. No file watcher, in either app. |
| P5-R5 | When is the `src/main/` type leak repaired? | Task 2 of this phase. Two of its four files are already open. |
| P5-R7 | An entry StewardX cannot decode — drop the row, or refuse the file? | Refuse. Phase 1 dropped it, which was safe while StewardX only read. A save would now delete it from the user's file. Steward fails the whole decode on a missing required field, so refusing is both faithful and safe. |
| P5-R14 | Does `moveRoots` copy Steward's duplicate-id hole? | No. It deduplicates. Faithfulness there costs a config the next load refuses; the divergence costs nothing. |
| P5-R13 | One IPC channel per mutation, or one for all? | One `workspaces:mutate` with a union payload. One handler, so the read-mutate-write sequence and the refusal contract exist once. |
| P5-R12 | Where do the settings mutations live? | Task 7, with the fields they set. Task 3 keeps the structural seven, and gains `rename`, which Steward has no counterpart for. |
| P5-R10 | Does `configStore` cache the parsed config? | No. Stateless: every read and write re-parses. `loadError` is a returned value, not a field. |
| P5-R11 | When does the first-launch copy from Steward happen? | Once, from `app.whenReady()`. Never as a side effect of a read. |
| P5-R6 | Who broadcasts `config:changed`? | `configStore` emits at the write; `ipc.ts` subscribes once and forwards. Not the mutation handlers — the one that forgets is a silent staleness bug. |
| P5-R15 | Is Task 5 one dispatch? | No. Three: 5a the error surface and Re-import, 5b the row context menu and the archived list, 5c the New Workspace sheet and drag onto a group. Six features in one diff is a review no one can hold in their head. |
| P5-R16 | Which write fires the change listeners? | `atomicWriteWorkspacesFile`, the one real writer — not `writeWorkspaces`. Otherwise a re-import replaces the file and every open window keeps showing the old list. |
| P5-R17 | Does `add` accept an id already in the list? | No. It refuses. Steward accepts it and rejects the duplicate at the next load, which leaves a file no in-app action can repair. |
| P5-R18 | What stops two mutations from racing? | One queue, in `configStore`. The read-mutate-write is `mutateWorkspaces`, not a sequence each handler repeats. |
| P5-R19 | How does the row menu know it may not mutate? | By the sidebar's last read. A failed read hides every mutating item, as Steward hides them when `canMutate` is false — not disables them. |
| P5-R20 | Does the archived list offer permanent delete? | Not in this phase. Unarchive and Remove-from-config only. `git worktree remove` needs worktree creation, which StewardX does not have. |
| P5-R21 | What is the New Workspace sheet? | A native folder picker. Steward has no sheet to port — `NSOpenPanel` plus the folder's last path component as the name. A typed path would need validation Steward never wrote. |
| P5-R22 | What happens when the picked folder is already a workspace? | It is unarchived and selected, and nothing is created — Steward's behaviour, with its visible/hidden preference steps collapsed, since StewardX has no such field. |
| P5-R23 | Where does drag-and-drop split? | At `resolveDrop`, a pure function over the rendered rows taking SwiftUI's own three inputs. All eleven `SidebarDropTests` methods port onto it; only the pointer-to-index math is new. |
| P5-R24 | May the user drag while the active-only filter is on? | No, and not on a failed read either. Steward disables the whole handler in both cases rather than resolve a drop against rows that are not all rendered. |
